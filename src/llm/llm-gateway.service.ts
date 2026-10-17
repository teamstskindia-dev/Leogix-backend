import { Inject, Injectable, Logger } from '@nestjs/common';
import { isFreeModel, ROUTING_CONFIG, type RoutingConfig } from './config/routing.config.js';
import { OpenRouterClient, OpenRouterError, type ChatMessageParam, type ChatParams } from './openrouter.client.js';
import { ModelRegistryService } from './model-registry.service.js';
import { CostOptimizerService } from './layers/cost-optimizer.service.js';
import { validateResponse } from './response-validator.js';
import type { CandidateModel, RoutingDecision, UsageRecord, ValidationOutcome, WebSource } from './llm.types.js';

export interface GenerationResult {
  content: string;
  candidate: CandidateModel; // the model that produced the final answer
  servedModel: string;
  finishReason: string | null;
  usage: UsageRecord;
  actualCostUsd?: number;
  costSource: 'provider' | 'computed' | 'unknown';
  latencyMs: number;
  validation: ValidationOutcome;
  retryCount: number;
  fallbackCount: number;
  aborted: boolean;
}

export type GatewayEvent =
  | { type: 'model'; candidate: CandidateModel }
  | { type: 'delta'; content: string }
  | { type: 'reasoning'; content: string }
  | { type: 'sources'; sources: WebSource[] }
  | { type: 'done'; result: GenerationResult };

export class GenerationError extends Error {
  constructor(
    readonly cause: OpenRouterError,
    readonly retryCount: number,
    readonly fallbackCount: number,
    readonly lastModel: string,
  ) {
    super(cause.message);
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Executes a routing decision. Normal path = one call to the selected model.
 * Extra calls happen only on provider errors or hard validation failures, bounded by
 * maxRetriesSameModel (transient errors) and maxFallbacks (next-best candidate).
 */
@Injectable()
export class LlmGatewayService {
  private readonly logger = new Logger(LlmGatewayService.name);

  constructor(
    @Inject(ROUTING_CONFIG) private readonly config: RoutingConfig,
    private readonly client: OpenRouterClient,
    private readonly registry: ModelRegistryService,
    private readonly optimizer: CostOptimizerService,
  ) {}

  isConfigured() {
    return this.client.isConfigured();
  }

  private attemptPlan(decision: RoutingDecision): CandidateModel[] {
    return [decision.selected, ...decision.fallbacks.slice(0, this.config.maxFallbacks)];
  }

  private params(
    decision: RoutingDecision,
    candidate: CandidateModel,
    messages: ChatMessageParam[],
    temperature: number | undefined,
    signal?: AbortSignal,
  ): ChatParams {
    return {
      requestId: decision.requestId,
      model: candidate.model.id,
      messages,
      maxTokens:
        candidate === decision.selected
          ? decision.maxOutputTokens
          : this.optimizer.maxOutputTokens(candidate, decision.classification),
      // Reasoning models ignore temperature; only send effort to models that think
      temperature: candidate.model.reasoning ? undefined : temperature,
      reasoningEffort: candidate.model.reasoning
        ? decision.reasoningEffort === 'none' && candidate.model.reasoningAlwaysOn
          ? 'low'
          : decision.reasoningEffort
        : undefined,
      jsonMode: decision.classification.responseFormat === 'json',
      providerPreferences: candidate.model.providerPreferences,
      webSearch: decision.webSearch
        ? {
            ...this.config.webSearch,
            style:
              this.config.webSearch.style === 'auto'
                ? decision.webSearchMultiPart
                  ? 'tool'
                  : 'plugin'
                : this.config.webSearch.style,
          }
        : undefined,
      timeoutMs: this.config.requestTimeoutMs,
      signal,
    };
  }

  private actualCost(candidate: CandidateModel, usage: UsageRecord) {
    if (usage.providerCostUsd !== undefined) return { actualCostUsd: usage.providerCostUsd, costSource: 'provider' as const };
    if (usage.inputTokens !== undefined && usage.outputTokens !== undefined) {
      return {
        actualCostUsd: this.registry.computeCost(candidate.model, usage.inputTokens, usage.outputTokens),
        costSource: 'computed' as const,
      };
    }
    return { actualCostUsd: undefined, costSource: 'unknown' as const };
  }

  /** Saturated or missing models are skipped by the router for a while, so the next request doesn't wait on them. */
  private noteFailure(candidate: CandidateModel, err: OpenRouterError, stalled = false) {
    if (stalled || err.kind === 'rate_limited' || err.kind === 'model_unavailable') {
      this.registry.markUnhealthy(candidate.model.id, stalled ? 'stalled' : err.kind);
    }
  }

  /** Should we move on from this error? auth/abort stop everything; the rest may fall back. */
  private static stopsEverything(err: OpenRouterError) {
    return err.kind === 'auth' || err.kind === 'aborted';
  }

  async complete(
    decision: RoutingDecision,
    messages: ChatMessageParam[],
    opts: { temperature?: number; signal?: AbortSignal } = {},
  ): Promise<GenerationResult> {
    const startedAt = Date.now();
    const plan = this.attemptPlan(decision);
    let retryCount = 0;
    let lastError: OpenRouterError = new OpenRouterError('unknown', 'No attempt made');

    for (let i = 0; i < plan.length; i++) {
      const candidate = plan[i];
      for (let attempt = 0; attempt <= this.config.maxRetriesSameModel; attempt++) {
        if (attempt > 0) {
          retryCount++;
          await sleep(this.config.retryBackoffMs * attempt);
        }
        try {
          const res = await this.client.complete(this.params(decision, candidate, messages, opts.temperature, opts.signal));
          const validation = validateResponse(res.content, res.finishReason, decision.classification);
          if (validation.hardFailure) {
            lastError = new OpenRouterError('unknown', `Response failed validation: ${validation.outcome}`);
            this.logger.warn(`[${decision.requestId}] ${candidate.model.id} ${validation.outcome}; trying fallback`);
            break; // a different model is more useful than the same one again
          }
          return {
            content: res.content,
            candidate,
            servedModel: res.servedModel,
            finishReason: res.finishReason,
            usage: res.usage,
            ...this.actualCost(candidate, res.usage),
            latencyMs: Date.now() - startedAt,
            validation: validation.outcome,
            retryCount,
            fallbackCount: i,
            aborted: false,
          };
        } catch (e) {
          const err = OpenRouterClient.toError(e, opts.signal);
          lastError = err;
          this.logger.warn(`[${decision.requestId}] ${candidate.model.id} failed: ${err.kind} ${err.message}`);
          this.noteFailure(candidate, err);
          if (LlmGatewayService.stopsEverything(err)) throw new GenerationError(err, retryCount, i, candidate.model.id);
          if (!err.transient) break; // model unavailable / context too long: go to fallback
        }
      }
    }
    throw new GenerationError(lastError, retryCount, plan.length - 1, plan[plan.length - 1].model.id);
  }

  /**
   * Streaming version. Fallback is only possible before the first token reaches the user;
   * once text has been streamed, a failure is reported instead of silently switching models.
   */
  async *stream(
    decision: RoutingDecision,
    messages: ChatMessageParam[],
    opts: { temperature?: number; signal?: AbortSignal } = {},
  ): AsyncGenerator<GatewayEvent> {
    const startedAt = Date.now();
    const plan = this.attemptPlan(decision);
    let retryCount = 0;
    let lastError: OpenRouterError = new OpenRouterError('unknown', 'No attempt made');

    for (let i = 0; i < plan.length; i++) {
      const candidate = plan[i];
      for (let attempt = 0; attempt <= this.config.maxRetriesSameModel; attempt++) {
        if (attempt > 0) {
          retryCount++;
          await sleep(this.config.retryBackoffMs * attempt);
        }
        let content = '';
        let announced = false;
        // Stall watchdog: if the model sends nothing (no thinking, no text) for too long,
        // give up on it and move to the next candidate instead of leaving the user waiting.
        const idle = new AbortController();
        const signal = opts.signal ? AbortSignal.any([opts.signal, idle.signal]) : idle.signal;
        let idleTimer: ReturnType<typeof setTimeout> | undefined;
        // Free endpoints are often queued or rate-limited: if one hasn't started within a few
        // seconds, move on to the paid backup instead of keeping the user waiting
        let started = false;
        const free = isFreeModel(candidate.model.id);
        const armWatchdog = () => {
          clearTimeout(idleTimer);
          const wait = free && !started ? this.config.freeFirstTokenTimeoutMs : this.config.streamIdleTimeoutMs;
          idleTimer = setTimeout(() => idle.abort(), wait);
        };
        armWatchdog();
        try {
          for await (const ev of this.client.stream(this.params(decision, candidate, messages, opts.temperature, signal))) {
            if (ev.type === 'delta' || ev.type === 'reasoning') started = true;
            armWatchdog();
            if (ev.type === 'sources') {
              yield ev;
              continue;
            }
            if (ev.type === 'delta' || ev.type === 'reasoning') {
              if (!announced) {
                announced = true;
                yield { type: 'model', candidate };
              }
              if (ev.type === 'reasoning') {
                // Simple requests don't show thinking; the watchdog above still counts it as activity
                if (decision.showThinking) yield { type: 'reasoning', content: ev.content };
                continue;
              }
              content += ev.content;
              yield { type: 'delta', content: ev.content };
            } else {
              const validation = validateResponse(content, ev.finishReason, decision.classification);
              if (validation.outcome === 'empty') {
                lastError = new OpenRouterError('unknown', 'Model returned an empty response');
                break;
              }
              yield {
                type: 'done',
                result: {
                  content,
                  candidate,
                  servedModel: ev.servedModel,
                  finishReason: ev.finishReason,
                  usage: ev.usage,
                  ...this.actualCost(candidate, ev.usage),
                  latencyMs: Date.now() - startedAt,
                  validation: validation.outcome,
                  retryCount,
                  fallbackCount: i,
                  aborted: false,
                },
              };
              return;
            }
          }
          if (!content) break; // empty answer: try the next candidate
        } catch (e) {
          const stalled = idle.signal.aborted && !opts.signal?.aborted;
          const err = stalled
            ? new OpenRouterError('timeout', `No response for ${this.config.streamIdleTimeoutMs / 1000}s`)
            : OpenRouterClient.toError(e, opts.signal);
          lastError = err;
          if (err.kind === 'aborted') {
            // User left: report what was produced so it can be saved and billed correctly
            yield {
              type: 'done',
              result: {
                content,
                candidate,
                servedModel: candidate.model.id,
                finishReason: null,
                usage: {},
                actualCostUsd: undefined,
                costSource: 'unknown',
                latencyMs: Date.now() - startedAt,
                validation: 'skipped',
                retryCount,
                fallbackCount: i,
                aborted: true,
              },
            };
            return;
          }
          this.logger.warn(`[${decision.requestId}] ${candidate.model.id} stream failed: ${err.kind} ${err.message}`);
          this.noteFailure(candidate, err, stalled);
          if (content || LlmGatewayService.stopsEverything(err)) {
            throw new GenerationError(err, retryCount, i, candidate.model.id);
          }
          // A stalled model won't get faster on retry: go straight to the next candidate
          if (stalled || !err.transient) break;
        } finally {
          clearTimeout(idleTimer);
        }
      }
    }
    throw new GenerationError(lastError, retryCount, plan.length - 1, plan[plan.length - 1].model.id);
  }
}
