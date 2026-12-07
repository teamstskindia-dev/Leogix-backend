import { BILLING_HINT, isBillingError } from './billing.js';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { isFreeModel, ROUTING_CONFIG, type RoutingConfig } from './config/routing.config.js';
import { hasFileParts, OpenRouterClient, OpenRouterError, type ChatMessageParam, type ChatParams } from './openrouter.client.js';
import { ModelRegistryService } from './model-registry.service.js';
import { CostOptimizerService } from './layers/cost-optimizer.service.js';
import { validateResponse } from './response-validator.js';
import { cutRepetition, RepetitionGuard } from './repetition-guard.js';
import { estimateTokens } from './layers/prompt-classifier.service.js';
import { samplingParams } from './sampling.js';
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

/** finishReason of a reply stopped because it started repeating itself. */
export const REPETITION = 'repetition';

const sum = (a?: number, b?: number) => (a === undefined ? b : b === undefined ? a : a + b);
const addUsage = (a: UsageRecord, b: UsageRecord): UsageRecord => ({
  inputTokens: sum(a.inputTokens, b.inputTokens),
  outputTokens: sum(a.outputTokens, b.outputTokens),
  providerCostUsd: sum(a.providerCostUsd, b.providerCostUsd),
  webSearches: sum(a.webSearches, b.webSearches),
});

const CONTINUE_PROMPT =
  'Your previous reply was cut off by the length limit. Continue it from the exact point where it stopped: ' +
  'no greeting, no recap, and do not repeat anything already written. If it stopped mid-sentence, mid-list ' +
  'or mid-table, finish that first, in the same language and format.';

interface Continuation {
  content: string;
  finishReason: string | null;
  usage: UsageRecord;
  aborted: boolean;
}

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
    const plan = [decision.selected, ...decision.fallbacks.slice(0, this.config.maxFallbacks)];
    const lastResort = this.lastResort(decision, plan);
    return lastResort ? [...plan, lastResort] : plan;
  }

  /**
   * One more model when every planned one fails before answering (stalls, empty answers, provider
   * errors): the user gets an answer instead of "Sorry, I couldn't answer this time". Not when the
   * request needs something it can't do (JSON, a longer context) or it is already in the plan.
   */
  private lastResort(decision: RoutingDecision, plan: CandidateModel[]): CandidateModel | undefined {
    const id = this.config.lastResortModel;
    if (!id || plan.some((c) => c.model.id === id) || this.registry.isCoolingDown(id)) return undefined;
    const model = this.registry.getModels().find((m) => m.id === id && m.enabled);
    if (!model) return undefined;
    const c = decision.classification;
    if (c.estimatedInputTokens > model.contextWindow * 0.9) return undefined;
    if (c.responseFormat === 'json' && !model.supportsJson) return undefined;
    if (c.multimodalRequired && !model.multimodal) return undefined;
    return {
      model,
      taskQuality: model.quality[c.taskType] ?? 0,
      estimatedInputTokens: c.estimatedInputTokens,
      estimatedOutputTokens: c.estimatedOutputTokens,
      estimatedCostUsd: 0,
      pricingSource: model.pricing.source,
    };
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
      // Task-based temperature / top_p (none for reasoning models); only send effort to models that think
      ...samplingParams(candidate.model, decision.classification.taskType, temperature),
      reasoningEffort: candidate.model.reasoning
        ? decision.reasoningEffort === 'none' && candidate.model.reasoningAlwaysOn
          ? 'low'
          : decision.reasoningEffort === 'none' && candidate.model.reasoningOptional
            ? undefined
            : decision.reasoningEffort
        : undefined,
      jsonMode: decision.classification.responseFormat === 'json',
      providerPreferences: candidate.model.providerPreferences,
      autoRouter: candidate.model.autoRouter,
      sessionId: decision.sessionId,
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
        : decision.webSearchOnDemand
          ? // The model decides: the search tool, one search at most (only charged if it is used)
            { ...this.config.webSearch, style: 'tool', maxSearches: 1 }
          : undefined,
      pdfEngine: hasFileParts(messages) ? process.env.PDF_PARSER_ENGINE || 'pdf-text' : undefined,
      timeoutMs: this.config.requestTimeoutMs,
      signal,
    };
  }

  private actualCost(candidate: CandidateModel, usage: UsageRecord) {
    if (usage.providerCostUsd !== undefined) return { actualCostUsd: usage.providerCostUsd, costSource: 'provider' as const };
    // The Auto Router's price depends on the model it picked: only the provider's figure is right
    if (usage.inputTokens !== undefined && usage.outputTokens !== undefined && !candidate.model.autoRouter) {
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
          const raw = await this.client.complete(this.params(decision, candidate, messages, opts.temperature, opts.signal));
          // A reply that loops is cut where the repetition starts
          const cut = cutRepetition(raw.content);
          const res = cut.repeated ? { ...raw, content: cut.content, finishReason: REPETITION } : raw;
          if (cut.repeated) this.logger.warn(`[${decision.requestId}] ${candidate.model.id} started repeating itself; cut the reply`);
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
          if (isBillingError(err.status, err.message)) this.logger.error(`[${decision.requestId}] ${BILLING_HINT}: ${err.message}`);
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
        // Stops a reply that starts looping (the same paragraph over and over)
        const guard = new RepetitionGuard();
        // Stall watchdog: if the model sends nothing (no thinking, no text) for too long,
        // give up on it and move to the next candidate instead of leaving the user waiting.
        const idle = new AbortController();
        const signal = opts.signal ? AbortSignal.any([opts.signal, idle.signal]) : idle.signal;
        let idleTimer: ReturnType<typeof setTimeout> | undefined;
        // Free endpoints are often queued or rate-limited: if one hasn't started within a few
        // seconds, move on to the paid backup instead of keeping the user waiting
        let started = false;
        const free = isFreeModel(candidate.model.id);
        const params = this.params(decision, candidate, messages, opts.temperature, signal);
        // How long the model may send nothing: its first token may take long while it thinks
        const waitMs = () =>
          started
            ? this.config.streamIdleTimeoutMs
            : free
              ? this.config.freeFirstTokenTimeoutMs
              : candidate.model.reasoning && params.reasoningEffort
                ? Math.max(this.config.reasoningFirstTokenTimeoutMs, this.config.streamIdleTimeoutMs)
                : this.config.streamIdleTimeoutMs;
        let waited = 0;
        const armWatchdog = () => {
          clearTimeout(idleTimer);
          waited = waitMs();
          idleTimer = setTimeout(() => idle.abort(), waited);
        };
        armWatchdog();
        try {
          for await (const ev of this.client.stream(params)) {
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
              // Looping: stop the model here (leaving the loop closes the provider stream)
              if (guard.push(ev.content)) break;
            } else {
              let { finishReason, usage } = ev;
              let aborted = false;
              // Hit max_tokens mid-answer: the same model carries on, streamed into the same reply
              // (never a reply that is repeating itself: more of it would only be more repetition)
              clearTimeout(idleTimer);
              if (finishReason === 'length' && guard.flush()) finishReason = REPETITION;
              for (let n = 0; finishReason === 'length' && content && !aborted && n < this.config.maxContinuations; n++) {
                this.logger.warn(`[${decision.requestId}] ${candidate.model.id} hit max_tokens; continuing (${n + 1}/${this.config.maxContinuations})`);
                const more = yield* this.continueAnswer(decision, candidate, messages, content, opts, guard);
                content += more.content;
                usage = addUsage(usage, more.usage);
                finishReason = more.finishReason;
                aborted = more.aborted;
                if (!more.content) break; // the follow-up failed or added nothing: don't keep asking
              }
              if (finishReason === 'length' && !aborted) {
                this.logger.warn(`[${decision.requestId}] ${candidate.model.id} answer still cut off at max_tokens`);
              }
              if (finishReason === REPETITION) {
                this.logger.warn(`[${decision.requestId}] ${candidate.model.id} started repeating itself; stopped it`);
              }
              const validation = validateResponse(content, finishReason, decision.classification);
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
                  finishReason,
                  usage,
                  ...this.actualCost(candidate, usage),
                  latencyMs: Date.now() - startedAt,
                  validation: aborted ? 'skipped' : validation.outcome,
                  retryCount,
                  fallbackCount: i,
                  aborted,
                },
              };
              return;
            }
          }
          if (guard.tripped) {
            // Stopped before the provider's final event: its token count is estimated for the cost log
            this.logger.warn(`[${decision.requestId}] ${candidate.model.id} started repeating itself; stopped it`);
            const usage: UsageRecord = {
              inputTokens: decision.classification.estimatedInputTokens,
              outputTokens: estimateTokens(content),
            };
            yield {
              type: 'done',
              result: {
                content,
                candidate,
                servedModel: candidate.model.id,
                finishReason: REPETITION,
                usage,
                ...this.actualCost(candidate, usage),
                latencyMs: Date.now() - startedAt,
                validation: 'repetitive',
                retryCount,
                fallbackCount: i,
                aborted: false,
              },
            };
            return;
          }
          if (!content) break; // empty answer: try the next candidate
        } catch (e) {
          const stalled = idle.signal.aborted && !opts.signal?.aborted;
          const err = stalled
            ? new OpenRouterError('timeout', `No response for ${waited / 1000}s`)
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

  /**
   * One follow-up call after a reply was cut off at max_tokens: streams the rest as deltas.
   * Never throws: the user already has part of the answer, so on failure we keep what we have.
   */
  private async *continueAnswer(
    decision: RoutingDecision,
    candidate: CandidateModel,
    messages: ChatMessageParam[],
    sofar: string,
    opts: { temperature?: number; signal?: AbortSignal },
    guard?: RepetitionGuard,
  ): AsyncGenerator<GatewayEvent, Continuation> {
    const idle = new AbortController();
    const signal = opts.signal ? AbortSignal.any([opts.signal, idle.signal]) : idle.signal;
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    const armWatchdog = () => {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => idle.abort(), this.config.streamIdleTimeoutMs);
    };
    const base = this.params(
      decision,
      candidate,
      [...messages, { role: 'assistant', content: sofar }, { role: 'user', content: CONTINUE_PROMPT }],
      opts.temperature,
      signal,
    );
    // The answer is already planned and researched: think briefly and don't search again
    const params: ChatParams = {
      ...base,
      webSearch: undefined,
      reasoningEffort: base.reasoningEffort && base.reasoningEffort !== 'none' ? 'low' : base.reasoningEffort,
    };

    let content = '';
    armWatchdog();
    try {
      for await (const ev of this.client.stream(params)) {
        armWatchdog();
        if (ev.type === 'delta') {
          content += ev.content;
          yield { type: 'delta', content: ev.content };
          if (guard?.push(ev.content)) return { content, finishReason: REPETITION, usage: {}, aborted: false };
        } else if (ev.type === 'done') {
          return { content, finishReason: ev.finishReason, usage: ev.usage, aborted: false };
        }
      }
    } catch (e) {
      const err = OpenRouterClient.toError(e, opts.signal);
      if (err.kind === 'aborted' && opts.signal?.aborted) return { content, finishReason: null, usage: {}, aborted: true };
      this.logger.warn(`[${decision.requestId}] continuation failed: ${err.kind} ${err.message}`);
    } finally {
      clearTimeout(idleTimer);
    }
    return { content, finishReason: 'length', usage: {}, aborted: false };
  }
}
