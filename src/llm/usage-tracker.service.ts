import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service.js';
import type { RoutingDecision, UserTier } from './llm.types.js';
import type { GenerationResult } from './llm-gateway.service.js';

export interface TrackContext {
  requestId: string;
  userId?: string;
  conversationId?: string;
  userTier: UserTier;
}

/** The model that wrote the answer: with the Auto Router, the one it picked (OpenRouter reports it). */
export function answeredBy(result: Pick<GenerationResult, 'candidate' | 'servedModel'>): string {
  return result.candidate.model.autoRouter && result.servedModel ? result.servedModel : result.candidate.model.id;
}

export interface ImageUsage {
  style: string;
  method: 'llm' | 'rules';
  candidates: string[];
  finalModel?: string;
  reason: string;
  estCostUsd: number;
  costUsd?: number;
  latencyMs: number;
  // aborted: stopped by the user (still counted in the month's spend when it was paid for)
  status: 'success' | 'failed' | 'rejected' | 'aborted';
  errorKind?: string;
  fallbackCount: number;
  // Videos: automatic retries after the quality check, and its verdict ("quality pass 82")
  retryCount?: number;
  validation?: string;
  // Pictures: the kind of picture (image prompt types, pgvector) and whether it chose the model
  promptType?: string;
  promptTypeSimilarity?: number;
  promptTypeRouted?: boolean;
}

export type TrackOutcome =
  | { status: 'success' | 'aborted'; result: GenerationResult }
  // errorMessage: what the provider said ("Reasoning is mandatory…"), kept in the admin log
  | { status: 'failed'; errorKind: string; errorMessage?: string; retryCount: number; fallbackCount: number; finalModel?: string; latencyMs: number }
  | { status: 'rejected'; errorKind: string };

/**
 * Records every routing decision with estimated and actual cost, separately.
 * Writes are fire-and-forget so analytics can never break a chat request.
 * Prompt / response text is intentionally never logged or stored here.
 */
@Injectable()
export class UsageTrackerService {
  private readonly logger = new Logger('LlmUsage');

  constructor(private readonly prisma: PrismaService) {}

  record(ctx: TrackContext, decision: RoutingDecision | null, outcome: TrackOutcome) {
    const c = decision?.classification;
    const sel = decision?.selected;
    const result = 'result' in outcome ? outcome.result : undefined;

    const row = {
      requestId: ctx.requestId,
      userId: ctx.userId ?? null,
      conversationId: ctx.conversationId ?? null,
      userTier: ctx.userTier,
      taskType: c?.taskType ?? 'unknown',
      complexity: c?.complexity ?? 'unknown',
      classificationMethod: c?.method ?? 'none',
      classificationConfidence: c?.confidence ?? 0,
      candidateModels: decision?.candidates.map((x) => x.model.id) ?? [],
      selectedModel: sel?.model.id ?? 'none',
      finalModel: (result && answeredBy(result)) ?? ('finalModel' in outcome ? (outcome.finalModel ?? null) : null),
      selectionReason:
        (decision?.reason ?? ('errorKind' in outcome ? outcome.errorKind : '')) +
        ('errorMessage' in outcome && outcome.errorMessage ? ` | error: ${outcome.errorMessage.slice(0, 300)}` : ''),
      withinPolicy: decision?.withinPolicy ?? false,
      estInputTokens: sel?.estimatedInputTokens ?? 0,
      estOutputTokens: sel?.estimatedOutputTokens ?? 0,
      estCostUsd: sel?.estimatedCostUsd ?? 0,
      pricingSource: sel?.pricingSource ?? 'none',
      actualInputTokens: result?.usage.inputTokens ?? null,
      actualOutputTokens: result?.usage.outputTokens ?? null,
      actualCostUsd: result?.actualCostUsd ?? null,
      costSource: result?.costSource ?? null,
      latencyMs: result?.latencyMs ?? ('latencyMs' in outcome ? outcome.latencyMs : null),
      validation: result?.validation ?? null,
      retryCount: result?.retryCount ?? ('retryCount' in outcome ? outcome.retryCount : 0),
      fallbackCount: result?.fallbackCount ?? ('fallbackCount' in outcome ? outcome.fallbackCount : 0),
      status: outcome.status,
      errorKind: 'errorKind' in outcome ? outcome.errorKind : null,
      promptType: decision?.matchedPromptTypes?.types[0]?.name ?? null,
      promptTypeSimilarity: decision?.matchedPromptTypes?.types[0]?.similarity ?? null,
      promptTypeRouted: !!decision?.promptTypes,
    };

    // Structured log line (JSON) for log pipelines
    this.logger.log(
      JSON.stringify({
        event: 'llm_request',
        requestId: row.requestId,
        status: row.status,
        task: row.taskType,
        promptType: row.promptType,
        promptTypeRouted: row.promptTypeRouted,
        complexity: row.complexity,
        method: row.classificationMethod,
        selected: row.selectedModel,
        final: row.finalModel,
        estCostUsd: Number(row.estCostUsd.toFixed(6)),
        actualCostUsd: row.actualCostUsd,
        costSource: row.costSource,
        latencyMs: row.latencyMs,
        validation: row.validation,
        retries: row.retryCount,
        fallbacks: row.fallbackCount,
        errorKind: row.errorKind,
      }),
    );

    void this.prisma.llmRequestLog.create({ data: row }).catch((err: any) => {
      this.logger.warn(`Could not persist usage record ${row.requestId}: ${err?.message}`);
    });
  }

  /**
   * One created (or failed) image, in the same table as chat answers, so the admin page shows its
   * model and price next to everything else. taskType "image_generation", complexity = the style.
   */
  recordImage(ctx: TrackContext, r: ImageUsage) {
    this.recordMedia('image_generation', ctx, r);
  }

  /** A video clip: same shape as an image row; `style` holds the shape and length ("16:9 5s"). */
  recordVideo(ctx: TrackContext, r: ImageUsage) {
    this.recordMedia('video_generation', ctx, r);
  }

  private recordMedia(taskType: 'image_generation' | 'video_generation', ctx: TrackContext, r: ImageUsage) {
    const row = {
      requestId: ctx.requestId,
      userId: ctx.userId ?? null,
      conversationId: ctx.conversationId ?? null,
      userTier: ctx.userTier,
      taskType,
      complexity: r.style,
      classificationMethod: r.method,
      classificationConfidence: r.method === 'llm' ? 0.75 : 0.5,
      candidateModels: r.candidates,
      selectedModel: r.candidates[0] ?? 'none',
      finalModel: r.finalModel ?? null,
      selectionReason: r.reason,
      withinPolicy: true,
      estInputTokens: 0,
      estOutputTokens: 0,
      estCostUsd: r.estCostUsd,
      pricingSource: 'catalog',
      actualInputTokens: null,
      actualOutputTokens: null,
      actualCostUsd: r.costUsd ?? null,
      costSource: r.costUsd !== undefined ? 'provider' : null,
      latencyMs: r.latencyMs,
      validation: r.validation ?? null,
      retryCount: r.retryCount ?? 0,
      fallbackCount: r.fallbackCount,
      status: r.status,
      errorKind: r.errorKind ?? null,
      promptType: r.promptType ?? null,
      promptTypeSimilarity: r.promptTypeSimilarity ?? null,
      promptTypeRouted: !!r.promptTypeRouted,
    };
    this.logger.log(JSON.stringify({ event: taskType, promptType: row.promptType, requestId: row.requestId, status: row.status, style: r.style, model: row.finalModel, costUsd: row.actualCostUsd, latencyMs: row.latencyMs }));
    void this.prisma.llmRequestLog.create({ data: row }).catch((err: any) => {
      this.logger.warn(`Could not persist ${taskType} usage ${row.requestId}: ${err?.message}`);
    });
  }

  /** Aggregates for the admin analytics endpoint. */
  async stats(sinceDays = 7) {
    const since = new Date(Date.now() - sinceDays * 24 * 60 * 60 * 1000);
    const where = { createdAt: { gte: since } };
    const [totals, byModel, byTask, byStatus] = await Promise.all([
      this.prisma.llmRequestLog.aggregate({
        where,
        _count: { _all: true },
        _sum: { estCostUsd: true, actualCostUsd: true, retryCount: true, fallbackCount: true },
        _avg: { latencyMs: true },
      }),
      this.prisma.llmRequestLog.groupBy({
        by: ['finalModel'],
        where,
        _count: { _all: true },
        _sum: { actualCostUsd: true, estCostUsd: true },
      }),
      this.prisma.llmRequestLog.groupBy({
        by: ['taskType', 'complexity'],
        where,
        _count: { _all: true },
        _sum: { actualCostUsd: true },
      }),
      this.prisma.llmRequestLog.groupBy({ by: ['status'], where, _count: { _all: true } }),
    ]);
    return { since: since.toISOString(), totals, byModel, byTask, byStatus };
  }
}
