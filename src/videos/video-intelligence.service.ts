import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import type { UserTier } from '../llm/llm.types.js';
import { VideoBlockedError, VideoGenerationService, type GeneratedVideo, type SubmittedVideoJob, type VideoPlan } from './video-generation.service.js';
import { VideoQualityService, type QualityCheck, type VideoQualityReport } from './video-quality.service.js';
import { VideoAnalyticsService, type VideoAttemptLog } from './video-analytics.service.js';
import { loadVideoIntelligenceConfig, VIDEO_INTELLIGENCE_CONFIG, type VideoIntelligenceConfig } from './video-intelligence.config.js';
import { clipSeconds, videoCostUsd, type VideoModel, type VideoRatings } from './video-models.js';
import { requirementsFromText, type VideoRequirements } from './video-router.js';
import { retryPrompt } from './video-prompt-adapter.js';

export interface IntelligentVideoInput {
  plan: VideoPlan;
  tier: UserTier;
  image?: string;
  userText: string;
  requestId: string;
  userId?: string;
  conversationId?: string;
  // The assistant message the clip is delivered with (its thumbs up / down feed the analytics)
  messageId?: string;
  // Called when a retry starts, so the page can say the clip is being improved
  onRetry?: () => void;
  // Called with the provider's job once it is accepted (kept so a restart can resume it)
  onSubmitted?: (job: SubmittedVideoJob) => void;
}

export interface IntelligentVideo extends GeneratedVideo {
  // Spend on every clip made for this request (first + retry), for the usage log
  totalCostUsd?: number;
  retryCount: number;
  quality?: VideoQualityReport;
  // The prompt the delivered clip was made from
  prompt: string;
}

// A failed check of one of these is a model weakness: a better model may help, the same one less so
const MODEL_WEAKNESS: Partial<Record<string, (keyof VideoRatings)[]>> = {
  artifacts: ['realism', 'motion'],
  motion: ['motion'],
  camera: ['cinematic'],
  style: ['animation', 'realism', 'cinematic'],
  // The face or product drifted away from the user's picture
  identity: ['adherence', 'realism'],
};

/**
 * Better clips for the money: the routed model makes the clip, a vision model checks it against
 * the request, and only when something important is missing (and the request's cost limit allows)
 * one more clip is made with just the missed instructions restated, on the same model or, for a
 * model weakness, a better one. The better of the two is delivered. Every attempt is logged.
 */
@Injectable()
export class VideoIntelligenceService {
  private readonly logger = new Logger(VideoIntelligenceService.name);
  private readonly config: VideoIntelligenceConfig;

  constructor(
    private readonly videos: VideoGenerationService,
    private readonly quality: VideoQualityService,
    private readonly analytics: VideoAnalyticsService,
    @Optional() @Inject(VIDEO_INTELLIGENCE_CONFIG) config?: VideoIntelligenceConfig,
  ) {
    this.config = config ?? loadVideoIntelligenceConfig();
  }

  async generate(input: IntelligentVideoInput): Promise<IntelligentVideo> {
    const { plan, tier, image } = input;
    const requirements: VideoRequirements = plan.requirements ?? requirementsFromText(plan.prompt, plan.audio);
    const limit = this.config.maxRequestCostUsd[tier] ?? 0;

    let first: GeneratedVideo;
    try {
      first = await this.videos.generate(plan, tier, image, undefined, input.onSubmitted);
    } catch (err) {
      this.analytics.record(this.attemptLog(input, requirements, 0, plan, { failed: err as Error }));
      throw err;
    }
    const firstSpend = this.spend(first, plan);

    const canCheck = this.config.evalMode !== 'off' && !this.quality.unavailable();
    // Only make the user wait for a check when its result could pay for itself (a retry is possible)
    // An edited clip is never made again by itself: a retry would be planned as a new clip
    const retryPossible =
      canCheck && plan.previous !== 'edit' && this.config.evalMode === 'retry' && this.config.maxAutoRetries > 0 && this.cheapestRetryCost(plan, tier, !!image, first.model) <= limit - firstSpend + 1e-9;

    if (!retryPossible) {
      const done: IntelligentVideo = { ...first, totalCostUsd: first.costUsd, retryCount: 0, prompt: plan.prompt };
      if (canCheck) {
        // Checked after delivery, for the analytics only
        void this.quality
          .evaluate(first.data, this.qualityInput(input, plan, requirements, first))
          .then((q) => this.analytics.record(this.attemptLog(input, requirements, 0, plan, { video: first, quality: q, delivered: true })));
      } else {
        this.analytics.record(this.attemptLog(input, requirements, 0, plan, { video: first, delivered: true }));
      }
      return done;
    }

    const firstQuality = await this.quality.evaluate(first.data, this.qualityInput(input, plan, requirements, first));
    const retry = firstQuality.evaluated && firstQuality.retryable.length ? this.retryPlan(plan, first, firstQuality.retryable, tier, !!image, limit - firstSpend) : undefined;
    if (!retry) {
      this.analytics.record(this.attemptLog(input, requirements, 0, plan, { video: first, quality: firstQuality, delivered: true }));
      return { ...first, totalCostUsd: first.costUsd, retryCount: 0, quality: firstQuality, prompt: plan.prompt };
    }

    this.logger.log(`[${input.requestId}] Clip missed ${firstQuality.retryable.map((c) => c.id).join(', ')}; one retry on ${retry.plan.modelId} (${retry.reason})`);
    input.onRetry?.();
    let second: GeneratedVideo | undefined;
    let secondError: Error | undefined;
    try {
      second = await this.videos.generate(retry.plan, tier, image, undefined, input.onSubmitted);
    } catch (err) {
      secondError = err as Error;
      this.logger.warn(`[${input.requestId}] Retry failed (${secondError.message}); delivering the first clip`);
    }
    const secondQuality = second ? await this.quality.evaluate(second.data, this.qualityInput(input, retry.plan, requirements, second)) : undefined;
    // The retry wins unless its check shows it is no better (more critical misses, or as many and a lower score)
    const useSecond = !!second && (!secondQuality?.evaluated || this.better(secondQuality, firstQuality));
    const retryReason = `${firstQuality.retryable.map((c) => `${c.id}: ${c.issue ?? 'missed'}`).join('; ')} | ${retry.reason}`;

    this.analytics.record(this.attemptLog(input, requirements, 0, plan, { video: first, quality: firstQuality, delivered: !useSecond }));
    this.analytics.record(
      this.attemptLog(input, requirements, 1, retry.plan, second ? { video: second, quality: secondQuality, delivered: useSecond, retryReason } : { failed: secondError, retryReason }),
    );

    const total = [first.costUsd, second?.costUsd].some((c) => c !== undefined) ? (first.costUsd ?? 0) + (second?.costUsd ?? 0) : undefined;
    const delivered = useSecond ? second! : first;
    return {
      ...delivered,
      latencyMs: first.latencyMs + (second?.latencyMs ?? 0),
      fallbackCount: first.fallbackCount + (second?.fallbackCount ?? 0),
      totalCostUsd: total,
      retryCount: 1,
      quality: useSecond ? (secondQuality ?? firstQuality) : firstQuality,
      prompt: useSecond ? retry.plan.prompt : plan.prompt,
    };
  }

  /** Is clip `a` (the retry) at least as good as `b`? Fewer critical misses wins; with as many, `a` unless it scores more than 5 points lower. */
  private better(a: VideoQualityReport, b: VideoQualityReport): boolean {
    if (a.retryable.length !== b.retryable.length) return a.retryable.length < b.retryable.length;
    return a.score >= b.score - 5;
  }

  /** What a clip cost: OpenRouter's figure, else the catalog estimate. */
  private spend(video: GeneratedVideo, plan: VideoPlan): number {
    return video.costUsd ?? videoCostUsd(video.model, video.seconds, plan.audio);
  }

  private cheapestRetryCost(plan: VideoPlan, tier: UserTier, fromImage: boolean, model: VideoModel): number {
    const same = videoCostUsd(model, clipSeconds(model, plan, tier), plan.audio);
    const others = this.videos.route(plan, tier, fromImage).ranked.map((m) => videoCostUsd(m, clipSeconds(m, plan, tier), plan.audio));
    return Math.min(same, ...others);
  }

  /**
   * The retry: the prompt with only the missed instructions restated, on the same model; for a
   * model weakness (artifacts, motion, style) a model rated higher in it, when one fits the money
   * left. Undefined when nothing affordable is left.
   */
  private retryPlan(plan: VideoPlan, first: GeneratedVideo, missed: QualityCheck[], tier: UserTier, fromImage: boolean, budget: number): { plan: VideoPlan; reason: string } | undefined {
    const cost = (m: VideoModel) => videoCostUsd(m, clipSeconds(m, plan, tier), plan.audio);
    const fixes = missed.map((c) => c.fix || (c.id === 'avoid' ? `Do not show: ${(plan.requirements?.avoid ?? []).join(', ')}` : c.label));
    const weakIn = [...new Set(missed.flatMap((c) => MODEL_WEAKNESS[c.id] ?? []))].filter((k) => k !== 'animation' || plan.requirements?.style === 'animation');
    let model: VideoModel | undefined;
    let why: string;
    if (weakIn.length) {
      const better = this.videos
        .route(plan, tier, fromImage, { exclude: [first.model.id], maxCostUsd: budget })
        .ranked.find((m) => weakIn.every((k) => m.ratings[k] >= first.model.ratings[k]) && weakIn.some((k) => m.ratings[k] > first.model.ratings[k]));
      model = better;
      why = better ? `switched model for ${weakIn.join('/')}` : `no better affordable model for ${weakIn.join('/')}; same model, fixed prompt`;
    } else {
      why = 'same model, missed instructions restated';
    }
    model ??= cost(first.model) <= budget + 1e-9 ? first.model : undefined;
    if (!model) return undefined;
    return {
      plan: { ...plan, prompt: retryPrompt(plan.prompt, fixes), modelId: model.id, route: [model.id], routeReason: `retry: ${why}` },
      reason: `${why}, ~$${cost(model).toFixed(2)}`,
    };
  }

  private qualityInput(input: IntelligentVideoInput, plan: VideoPlan, requirements: VideoRequirements, video: GeneratedVideo) {
    return {
      requestId: input.requestId,
      userText: input.userText,
      prompt: plan.prompt,
      requirements,
      seconds: video.seconds,
      audio: plan.audio,
      fromImage: !!input.image,
      // Compared with the frames: does the face / product still match the user's picture?
      referenceImage: input.image,
    };
  }

  private attemptLog(
    input: IntelligentVideoInput,
    requirements: VideoRequirements,
    attempt: number,
    plan: VideoPlan,
    r: { video?: GeneratedVideo; failed?: Error; quality?: VideoQualityReport; delivered?: boolean; retryReason?: string },
  ): VideoAttemptLog {
    const model = r.video?.model;
    const modelId = model?.id ?? plan.modelId ?? plan.route?.[0] ?? 'none';
    const est = model ? videoCostUsd(model, r.video!.seconds, plan.audio) : 0;
    const err = r.failed as (Error & { detail?: string }) | undefined;
    const blocked = err instanceof VideoBlockedError;
    return {
      requestId: input.requestId,
      attempt,
      userId: input.userId,
      conversationId: input.conversationId,
      messageId: input.messageId,
      userTier: input.tier,
      modelId,
      routingMode: plan.routingMode ?? 'legacy',
      routeReason:
        [plan.routeReason, r.video?.failures?.length ? `failed first: ${r.video.failures.join('; ')}` : '', r.video?.missingSound ? 'no sound track in the clip' : '', plan.plannerError ? `planner failed: ${plan.plannerError}` : '']
          .filter(Boolean)
          .join(' | ') || 'planner / default order',
      plannerModelId: plan.plannerModelId,
      prompt: plan.prompt,
      style: requirements.style,
      complexity: requirements.complexity,
      requestedSeconds: plan.seconds,
      seconds: r.video?.seconds,
      aspectRatio: plan.aspectRatio,
      audio: plan.audio,
      fromImage: !!input.image,
      estCostUsd: est,
      actualCostUsd: r.video?.costUsd,
      latencyMs: r.video?.latencyMs,
      status: r.video ? 'success' : blocked ? 'rejected' : 'failed',
      errorKind: err ? (blocked ? 'blocked' : 'video_failed') : undefined,
      errorDetail: err ? err.detail || err.message : undefined,
      quality: r.quality,
      retryReason: r.retryReason,
      delivered: !!r.delivered,
    };
  }
}
