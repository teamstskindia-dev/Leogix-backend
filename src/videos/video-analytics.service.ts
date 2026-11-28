import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service.js';
import { loadVideoIntelligenceConfig, VIDEO_INTELLIGENCE_CONFIG, type VideoIntelligenceConfig } from './video-intelligence.config.js';
import type { VideoModelStats } from './video-router.js';
import type { VideoQualityReport } from './video-quality.service.js';

/** One generation attempt, as the orchestrator knows it. */
export interface VideoAttemptLog {
  requestId: string;
  attempt: number;
  userId?: string;
  conversationId?: string;
  messageId?: string;
  userTier: string;
  modelId: string;
  routingMode: string;
  routeReason: string;
  plannerModelId?: string;
  prompt: string;
  style?: string;
  complexity?: string;
  requestedSeconds: number;
  seconds?: number;
  aspectRatio: string;
  audio: boolean;
  fromImage: boolean;
  estCostUsd: number;
  actualCostUsd?: number;
  latencyMs?: number;
  status: 'success' | 'failed' | 'rejected';
  errorKind?: string;
  errorDetail?: string;
  quality?: VideoQualityReport;
  retryReason?: string;
  delivered: boolean;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const STATS_TTL_MS = 10 * 60_000;
const STATS_DAYS = 30;

interface Row {
  requestId: string;
  attempt: number;
  modelId: string;
  messageId: string | null;
  status: string;
  estCostUsd: number;
  actualCostUsd: number | null;
  evalCostUsd: number | null;
  latencyMs: number | null;
  evaluated: boolean;
  qualityScore: number | null;
  qualityPassed: boolean | null;
  failedChecks: string[];
  delivered: boolean;
}

/** Spend of one attempt: what OpenRouter billed, else the estimate when a clip was made; plus the check. */
const spend = (r: Row) => (r.actualCostUsd ?? (r.status === 'success' ? r.estCostUsd : 0)) + (r.evalCostUsd ?? 0);

/**
 * A delivered clip counts as a success unless the user gave it a thumbs down, or (without a thumbs
 * up) its quality check failed. A thumbs up overrides the check.
 */
export const isSuccessful = (r: Pick<Row, 'delivered' | 'status' | 'qualityPassed'>, feedback?: string) =>
  r.delivered && r.status === 'success' && (feedback === 'up' || (feedback !== 'down' && r.qualityPassed !== false));

/**
 * Stores every video attempt and turns them into what the router and the admin need: pass rate per
 * model (cached), success rate and cost per successful video.
 */
@Injectable()
export class VideoAnalyticsService {
  private readonly logger = new Logger(VideoAnalyticsService.name);
  private readonly config: VideoIntelligenceConfig;
  private cached?: { at: number; stats: VideoModelStats };
  private loading?: Promise<void>;

  constructor(
    private readonly prisma: PrismaService,
    @Optional() @Inject(VIDEO_INTELLIGENCE_CONFIG) config?: VideoIntelligenceConfig,
  ) {
    this.config = config ?? loadVideoIntelligenceConfig();
  }

  /** Never throws and never delays the clip: a failed write is only logged. */
  record(a: VideoAttemptLog): void {
    const q = a.quality;
    const data: Prisma.VideoGenerationLogCreateInput = {
      requestId: a.requestId,
      attempt: a.attempt,
      userId: a.userId ?? null,
      conversationId: a.conversationId ?? null,
      messageId: a.messageId ?? null,
      userTier: a.userTier,
      modelId: a.modelId,
      provider: a.modelId.split('/')[0] || 'unknown',
      routingMode: a.routingMode,
      routeReason: a.routeReason.slice(0, 1000),
      plannerModelId: a.plannerModelId ?? null,
      prompt: this.config.logPrompts ? a.prompt.slice(0, 3000) : null,
      style: a.style ?? null,
      complexity: a.complexity ?? null,
      requestedSeconds: a.requestedSeconds,
      seconds: a.seconds ?? null,
      aspectRatio: a.aspectRatio,
      audio: a.audio,
      fromImage: a.fromImage,
      estCostUsd: a.estCostUsd,
      actualCostUsd: a.actualCostUsd ?? null,
      evalCostUsd: q?.costUsd ?? null,
      latencyMs: a.latencyMs ?? null,
      status: a.status,
      errorKind: a.errorKind ?? null,
      errorDetail: a.errorDetail?.slice(0, 1000) ?? null,
      evaluated: !!q?.evaluated,
      qualityScore: q?.evaluated ? q.score : null,
      qualityPassed: q?.evaluated ? q.passed : null,
      qualityChecks: q?.evaluated ? (q.checks as unknown as Prisma.InputJsonValue) : q?.skipped ? ({ skipped: q.skipped } as Prisma.InputJsonValue) : Prisma.JsonNull,
      failedChecks: q?.evaluated ? q.checks.filter((c) => !c.passed).map((c) => c.id) : [],
      retryReason: a.retryReason?.slice(0, 1000) ?? null,
      delivered: a.delivered,
    };
    void this.prisma.videoGenerationLog.create({ data }).catch((err: Error) => this.logger.warn(`Could not save video attempt ${a.requestId}#${a.attempt}: ${err.message}`));
  }

  /**
   * Pass rate per model over the last 30 days, for the router: a checked clip that failed, or a
   * delivered one the user gave a thumbs down, counts against the model. Cached for 10 minutes;
   * never blocks routing (the first call starts the load and returns what is cached, maybe nothing).
   */
  modelStats(): VideoModelStats | undefined {
    const fresh = this.cached && Date.now() - this.cached.at < STATS_TTL_MS;
    if (!fresh && !this.loading) {
      this.loading = this.loadStats()
        .catch((err: Error) => this.logger.warn(`Could not load video model stats: ${err.message}`))
        .finally(() => (this.loading = undefined));
    }
    return this.cached?.stats;
  }

  private async loadStats() {
    const rows = await this.rows(STATS_DAYS, 5000);
    const feedback = await this.feedbackFor(rows);
    const stats: VideoModelStats = new Map();
    for (const r of rows) {
      const fb = r.messageId ? feedback.get(r.messageId) : undefined;
      if (!r.evaluated && !fb) continue;
      const passed = fb ? fb === 'up' : r.qualityPassed === true;
      const s = stats.get(r.modelId) ?? { samples: 0, passRate: 0 };
      s.passRate = (s.passRate * s.samples + (passed ? 1 : 0)) / (s.samples + 1);
      s.samples++;
      stats.set(r.modelId, s);
    }
    this.cached = { at: Date.now(), stats };
  }

  private async rows(days: number, take: number): Promise<Row[]> {
    return await this.prisma.videoGenerationLog.findMany({
      where: { createdAt: { gte: new Date(Date.now() - days * DAY_MS) } },
      orderBy: { createdAt: 'desc' },
      take,
      select: {
        requestId: true, attempt: true, modelId: true, messageId: true, status: true, estCostUsd: true, actualCostUsd: true,
        evalCostUsd: true, latencyMs: true, evaluated: true, qualityScore: true, qualityPassed: true, failedChecks: true, delivered: true,
      },
    });
  }

  private async feedbackFor(rows: Row[]): Promise<Map<string, string>> {
    const ids = [...new Set(rows.filter((r) => r.delivered && r.messageId).map((r) => r.messageId!))];
    const out = new Map<string, string>();
    try {
      for (let i = 0; i < ids.length; i += 1000) {
        const found = await this.prisma.messageFeedback.findMany({ where: { messageId: { in: ids.slice(i, i + 1000) } }, select: { messageId: true, rating: true } });
        for (const f of found) out.set(f.messageId, f.rating);
      }
    } catch (err) {
      // e.g. the message_feedback table is missing in the database (seen 28 Nov 2026): the
      // analytics still work, without thumbs up / down
      this.logger.warn(`Could not read message feedback: ${(err as Error).message.split('\n').pop()}`);
    }
    return out;
  }

  /** Admin summary: per model and overall, success rate, quality, retries, feedback and cost per successful video. */
  async summary(days: number) {
    const rows = await this.rows(days, 20_000);
    const feedback = await this.feedbackFor(rows);
    const requests = new Map<string, Row[]>();
    for (const r of rows) requests.set(r.requestId, [...(requests.get(r.requestId) ?? []), r]);

    type Acc = {
      attempts: number; generated: number; failed: number; retries: number; delivered: number; evaluated: number; passed: number;
      scoreSum: number; up: number; down: number; successful: number; spendUsd: number; latencySum: number; latencyN: number;
    };
    const blank = (): Acc => ({ attempts: 0, generated: 0, failed: 0, retries: 0, delivered: 0, evaluated: 0, passed: 0, scoreSum: 0, up: 0, down: 0, successful: 0, spendUsd: 0, latencySum: 0, latencyN: 0 });
    const perModel = new Map<string, Acc>();
    const total = blank();
    const failedChecks = new Map<string, number>();

    for (const r of rows) {
      const fb = r.messageId && r.delivered ? feedback.get(r.messageId) : undefined;
      for (const acc of [total, perModel.get(r.modelId) ?? perModel.set(r.modelId, blank()).get(r.modelId)!]) {
        acc.attempts++;
        if (r.status === 'success') acc.generated++;
        else acc.failed++;
        if (r.attempt > 0) acc.retries++;
        if (r.delivered) acc.delivered++;
        if (r.evaluated) {
          acc.evaluated++;
          acc.scoreSum += r.qualityScore ?? 0;
          if (r.qualityPassed) acc.passed++;
        }
        if (fb === 'up') acc.up++;
        if (fb === 'down') acc.down++;
        if (isSuccessful(r, fb)) acc.successful++;
        acc.spendUsd += spend(r);
        if (r.latencyMs != null) {
          acc.latencySum += r.latencyMs;
          acc.latencyN++;
        }
      }
      for (const id of r.failedChecks) failedChecks.set(id.startsWith('must_') ? 'must_show' : id, (failedChecks.get(id.startsWith('must_') ? 'must_show' : id) ?? 0) + 1);
    }

    const round = (n: number, d = 4) => Math.round(n * 10 ** d) / 10 ** d;
    const view = (a: Acc) => ({
      attempts: a.attempts,
      generated: a.generated,
      failed: a.failed,
      retries: a.retries,
      delivered: a.delivered,
      evaluated: a.evaluated,
      qualityPassRate: a.evaluated ? round(a.passed / a.evaluated) : null,
      avgQualityScore: a.evaluated ? round(a.scoreSum / a.evaluated, 1) : null,
      feedback: { up: a.up, down: a.down },
      successful: a.successful,
      successRate: a.delivered ? round(a.successful / a.delivered) : null,
      spendUsd: round(a.spendUsd),
      // Every attempt's spend (failed clips and retries included) divided by the clips that succeeded
      costPerSuccessUsd: a.successful ? round(a.spendUsd / a.successful) : null,
      avgLatencyMs: a.latencyN ? Math.round(a.latencySum / a.latencyN) : null,
    });
    const retried = [...requests.values()].filter((attempts) => attempts.some((r) => r.attempt > 0));
    return {
      days,
      requests: requests.size,
      totals: view(total),
      retriedRequests: retried.length,
      // A retry "rescued" a request when its delivered clip came from the retry and succeeded
      retriesRescued: retried.filter((attempts) => attempts.some((r) => r.attempt > 0 && isSuccessful(r, r.messageId ? feedback.get(r.messageId) : undefined))).length,
      models: Object.fromEntries([...perModel.entries()].sort((a, b) => b[1].attempts - a[1].attempts).map(([id, acc]) => [id, view(acc)])),
      failedChecks: Object.fromEntries([...failedChecks.entries()].sort((a, b) => b[1] - a[1])),
      routerStats: Object.fromEntries(this.cached?.stats ?? new Map()),
      config: {
        routing: this.config.routing,
        evalMode: this.config.evalMode,
        maxAutoRetries: this.config.maxAutoRetries,
        maxRequestCostUsd: this.config.maxRequestCostUsd,
        evalMinScore: this.config.evalMinScore,
      },
    };
  }
}
