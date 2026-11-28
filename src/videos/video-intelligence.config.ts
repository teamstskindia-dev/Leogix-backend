import type { UserTier } from '../llm/llm.types.js';
import { videoBudgetUsd } from './video-models.js';

/**
 * off: no quality check, no automatic retry (the old flow).
 * log: every clip is checked after it is delivered, for the analytics only (never delays the user).
 * retry: the clip is checked before it is delivered; one that misses something important may be
 *        made once more, within the cost limit below.
 */
export type VideoEvalMode = 'off' | 'log' | 'retry';

/** smart: the router picks the model from the request's needs, ratings, results and price; planner: the planner LLM's pick (the old flow). */
export type VideoRoutingMode = 'smart' | 'planner';

export interface VideoIntelligenceConfig {
  routing: VideoRoutingMode;
  evalMode: VideoEvalMode;
  // Vision model that checks the frames (empty: the media planner model)
  evalModel?: string;
  evalFrames: number;
  evalTimeoutMs: number;
  // Below this score (0-100) a clip counts as failed even without a critical miss
  evalMinScore: number;
  // Camera moves and motion are judged from a few still frames: unreliable, so they do not cause a
  // paid retry unless this is set
  retryOnMotion: boolean;
  // Automatic retries per request (0 turns them off; never more than MAX_AUTO_RETRIES)
  maxAutoRetries: number;
  // Most that one request (first clip + any retry) may cost, per plan
  maxRequestCostUsd: Record<UserTier, number>;
  // Store the (enhanced, English) prompt with each attempt in video_generation_logs
  logPrompts: boolean;
  // Router: a model whose checked clips pass less often than this (with enough of them) is not "suitable"
  minPassRate: number;
  minSamples: number;
}

// The spec allows one automatic retry for now; a misconfiguration can never make it loop
export const MAX_AUTO_RETRIES = 1;

export const VIDEO_INTELLIGENCE_CONFIG = Symbol('VIDEO_INTELLIGENCE_CONFIG');

export function loadVideoIntelligenceConfig(env: Record<string, string | undefined> = process.env): VideoIntelligenceConfig {
  const num = (v: string | undefined, d: number, min = 0, max = Infinity) => {
    const n = v !== undefined && v !== '' ? Number(v) : NaN;
    return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : d;
  };
  const bool = (v: string | undefined, d: boolean) => (v === undefined || v === '' ? d : /^(1|true|yes|on)$/i.test(v));
  const evalMode = (['off', 'log', 'retry'] as const).find((m) => m === env.VIDEO_EVAL_MODE?.toLowerCase()) ?? 'retry';
  return {
    routing: env.VIDEO_ROUTING_MODE?.toLowerCase() === 'planner' ? 'planner' : 'smart',
    evalMode,
    evalModel: env.VIDEO_EVAL_MODEL || undefined,
    evalFrames: Math.round(num(env.VIDEO_EVAL_FRAMES, 4, 2, 8)),
    evalTimeoutMs: num(env.VIDEO_EVAL_TIMEOUT_MS, 30_000, 5_000, 120_000),
    evalMinScore: num(env.VIDEO_EVAL_MIN_SCORE, 60, 0, 100),
    retryOnMotion: bool(env.VIDEO_RETRY_ON_MOTION, false),
    // Off by default (owner's call, 28 Nov 2026): a retry doubled a 5 s clip to $0.30 and came out
    // worse. The check still runs after delivery, for the analytics. VIDEO_MAX_AUTO_RETRIES=1 turns it on.
    maxAutoRetries: Math.round(num(env.VIDEO_MAX_AUTO_RETRIES, 0, 0, MAX_AUTO_RETRIES)),
    maxRequestCostUsd: {
      guest: 0,
      // Defaults: room for a second cheap clip (e.g. two 5 s Grok clips, $0.30) but not two clips with sound
      free: num(env.VIDEO_MAX_REQUEST_COST_FREE_USD, Math.max(videoBudgetUsd('free', env), 0.35)),
      pro: num(env.VIDEO_MAX_REQUEST_COST_PRO_USD, Math.max(videoBudgetUsd('pro', env), 1.2)),
    },
    logPrompts: bool(env.VIDEO_LOG_PROMPTS, true),
    minPassRate: num(env.VIDEO_ROUTER_MIN_PASS_RATE, 0.6, 0, 1),
    minSamples: Math.round(num(env.VIDEO_ROUTER_MIN_SAMPLES, 20, 1)),
  };
}
