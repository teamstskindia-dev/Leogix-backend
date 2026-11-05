import type { UserTier } from '../llm/llm.types.js';

export const VIDEO_ASPECT_RATIOS = ['16:9', '9:16', '1:1'] as const;
export type VideoAspectRatio = (typeof VIDEO_ASPECT_RATIOS)[number];

export interface VideoModel {
  id: string;
  name: string;
  // What the planner reads when it picks a model for a request
  bestFor: string;
  resolution: '480p' | '720p';
  // Price per second of video at that resolution (with sound when the model makes it)
  usdPerSecond: number;
  // Lengths the model accepts, in seconds
  durations: number[];
  aspectRatios: VideoAspectRatio[];
  // Typical time to make a 5-second clip
  seconds: number;
  // Makes sound (speech, music, ambience) with the picture
  audio: boolean;
  // Can start from a picture ("animate this photo")
  acceptsImage: boolean;
}

const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);

/**
 * Text-to-video models on OpenRouter's Video API. Prices and times were measured on the same
 * 5-second prompt (October 2026): Grok Lite $0.15 / 33s, Veo Lite $0.20 / 61s (4s, with sound),
 * Seedance Mini $0.38 / 94s, Seedance Fast $0.21 / 101s, Wan 3.0 $0.21 / 109s.
 */
export const VIDEO_MODELS = {
  grokLite: {
    id: 'x-ai/grok-imagine-video-1.5-lite',
    name: 'Grok Imagine Video 1.5 Lite',
    bestFor: 'fastest and cheapest; good all-round realistic or stylised clips, any shape',
    resolution: '720p',
    usdPerSecond: 0.03,
    durations: range(1, 15),
    aspectRatios: ['16:9', '9:16', '1:1'],
    seconds: 35,
    audio: false,
    acceptsImage: true,
  },
  veoLite: {
    id: 'google/veo-3.1-lite',
    name: 'Veo 3.1 Lite',
    bestFor: 'clips WITH SOUND (speech, dialogue, music, ambient noise); very natural real-world motion; wide or tall only',
    resolution: '720p',
    usdPerSecond: 0.05,
    durations: [4, 6, 8],
    aspectRatios: ['16:9', '9:16'],
    seconds: 60,
    audio: true,
    acceptsImage: true,
  },
  seedanceMini: {
    id: 'bytedance/seedance-2.0-mini',
    name: 'Seedance 2.0 Mini',
    bestFor: 'smooth cinematic camera moves and fine detail at 720p; product shots, ads, travel',
    resolution: '720p',
    usdPerSecond: 0.076,
    durations: range(4, 15),
    aspectRatios: ['16:9', '9:16', '1:1'],
    seconds: 95,
    audio: false,
    acceptsImage: true,
  },
  seedanceFast: {
    id: 'bytedance/seedance-2.0-fast',
    name: 'Seedance 2.0 Fast',
    bestFor: 'cinematic motion at a lower 480p resolution',
    resolution: '480p',
    usdPerSecond: 0.042,
    durations: range(4, 15),
    aspectRatios: ['16:9', '9:16', '1:1'],
    seconds: 100,
    audio: false,
    acceptsImage: true,
  },
  wan3: {
    id: 'alibaba/wan-3.0',
    name: 'Wan 3.0',
    bestFor: 'animation, anime, cartoon and stylised art in motion (480p)',
    resolution: '480p',
    usdPerSecond: 0.05,
    durations: range(2, 30),
    aspectRatios: ['16:9', '9:16', '1:1'],
    seconds: 110,
    audio: false,
    acceptsImage: true,
  },
} satisfies Record<string, VideoModel>;

export const VIDEO_MODEL_LIST: VideoModel[] = Object.values(VIDEO_MODELS);

/** Most money one video may cost per plan (env VIDEO_MAX_COST_FREE_USD / VIDEO_MAX_COST_PRO_USD); guests get none. */
export function videoBudgetUsd(tier: UserTier, env: Record<string, string | undefined> = process.env): number {
  const n = (v: string | undefined, d: number) => (v !== undefined && v !== '' && Number.isFinite(Number(v)) ? Number(v) : d);
  if (tier === 'pro') return n(env.VIDEO_MAX_COST_PRO_USD, 0.8);
  if (tier === 'free') return n(env.VIDEO_MAX_COST_FREE_USD, 0.2);
  return 0;
}


/** Longest clip per plan, in seconds. */
export const maxVideoSeconds = (tier: UserTier) => (tier === 'pro' ? 10 : 5);

/** The length this model can make closest to what was asked, without going over `max` when it can help it. */
export function closestDuration(model: VideoModel, wanted: number, max: number): number {
  const fits = model.durations.filter((d) => d <= max);
  const pool = fits.length ? fits : [Math.min(...model.durations)];
  return pool.reduce((best, d) => (Math.abs(d - wanted) < Math.abs(best - wanted) ? d : best));
}


export const videoCostUsd = (model: VideoModel, seconds: number) => model.usdPerSecond * seconds;

/** The shape this model supports closest to the one asked for. */
export function closestVideoAspect(model: VideoModel, wanted: VideoAspectRatio): VideoAspectRatio {
  if (model.aspectRatios.includes(wanted)) return wanted;
  // A square request on a wide/tall-only model: wide is the safer frame
  return model.aspectRatios[0];
}

/** Models this plan can afford for a clip of `seconds` (each at the length it would actually make). */
export function affordableVideoModels(tier: UserTier, seconds: number, fromImage = false): VideoModel[] {
  const budget = videoBudgetUsd(tier);
  const max = maxVideoSeconds(tier);
  return VIDEO_MODEL_LIST.filter((m) => (!fromImage || m.acceptsImage) && videoCostUsd(m, closestDuration(m, seconds, max)) <= budget + 1e-9);
}

export const findVideoModel = (id: string) => VIDEO_MODEL_LIST.find((m) => m.id === id);
