import type { UserTier } from '../llm/llm.types.js';

export const VIDEO_ASPECT_RATIOS = ['16:9', '9:16', '1:1'] as const;
export type VideoAspectRatio = (typeof VIDEO_ASPECT_RATIOS)[number];

/**
 * How well a model does each kind of clip, 0 to 5 (0 = cannot). Initial values come from the
 * October 2026 side-by-side test noted below and the models' own descriptions; tune them with
 * VIDEO_MODEL_OVERRIDES once the video analytics (quality checks, thumbs up/down) have data.
 */
export interface VideoRatings {
  // Photoreal people, places and objects
  realism: number;
  // Natural, smooth movement without warping
  motion: number;
  // Deliberate camera moves, composition, lighting
  cinematic: number;
  // Anime, cartoon, 3D animation and stylised art
  animation: number;
  // Fine detail and sharpness (resolution matters here)
  detail: number;
  // Shows what the prompt asks for (subjects, objects, actions)
  adherence: number;
  // Speech, music and ambient sound
  audio: number;
}
export const VIDEO_RATING_KEYS = ['realism', 'motion', 'cinematic', 'animation', 'detail', 'adherence', 'audio'] as const satisfies readonly (keyof VideoRatings)[];

export interface VideoModel {
  id: string;
  name: string;
  // What the planner reads when it picks a model for a request
  bestFor: string;
  resolution: '360p' | '480p' | '720p';
  // Price per second of SILENT video at that resolution
  usdPerSecond: number;
  // Price per second with sound, when the model makes sound and it costs more
  usdPerSecondAudio?: number;
  // Lengths the model accepts, in seconds
  durations: number[];
  aspectRatios: VideoAspectRatio[];
  // Typical time to make a 5-second clip
  seconds: number;
  // Makes sound (speech, music, ambience) with the picture, and Leo routes sound requests to it
  audio: boolean;
  // Accepts the `generate_audio` flag (OpenRouter /videos/models lists it). Sent as false for a
  // silent clip, so a model whose default is "with sound" never makes (and bills) sound nobody asked for
  audioParam: boolean;
  // Accepts a negative prompt through OpenRouter's provider passthrough: the provider slug it goes under
  negativePromptProvider?: string;
  // Can start from a picture ("animate this photo")
  acceptsImage: boolean;
  // Also takes a picture as the LAST frame (frame_type "last_frame", OpenRouter /videos/models).
  // A face put into Leo's clip is sent as the first and the last frame, so the face can't drift away
  lastFrame?: boolean;
  // false: refuses a starting picture that shows a real person (most user photos do)
  realPeopleInPicture?: boolean;
  ratings: VideoRatings;
}

const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);

/**
 * Text-to-video models on OpenRouter's Video API. Prices and times were measured on the same
 * 5-second prompt (October 2026): Grok Lite $0.15 / 33s, Veo Lite $0.20 / 61s (4s, with sound),
 * Seedance Mini $0.38 / 94s, Seedance Fast $0.21 / 101s, Wan 3.0 $0.21 / 109s.
 * Sound: OpenRouter's catalog (16 Dec 2026) lists generate_audio for all five, at the same price as
 * silent for Seedance and Wan. Their audio ratings are starting values, not yet tested side by side:
 * Seedance stays below the 4 a clip with sound needs, so it is a backup and never replaces Veo there.
 * Defaults only: VIDEO_MODEL_OVERRIDES changes prices, ratings and on/off without a deploy, and the
 * actual cost OpenRouter reports (usage.cost) is what the logs record.
 */
export const VIDEO_MODELS = {
  grokLite: {
    id: 'x-ai/grok-imagine-video-1.5-lite',
    name: 'Grok Imagine Video 1.5 Lite',
    bestFor: 'fastest and cheapest; realistic or stylised clips WITH SOUND (speech, music, ambience), 1 to 15 seconds, any shape',
    resolution: '720p',
    // OpenRouter /videos/models (Nov 2026): cents_per_video_output_second_720p 3, and no separate audio price
    usdPerSecond: 0.03,
    usdPerSecondAudio: 0.03,
    durations: range(1, 15),
    aspectRatios: ['16:9', '9:16', '1:1'],
    seconds: 35,
    // Makes sound (the catalog lists generate_audio). Realism and action are weaker than Veo's
    // (28 Nov 2026: a "mouse hits a six" clip looked unreal and the action was weak), so realistic
    // clips go to Veo and Grok makes the cartoon / stylised ones and anything Veo can't afford.
    audio: true,
    audioParam: true,
    acceptsImage: true,
    ratings: { realism: 3, motion: 3, cinematic: 3, animation: 3, detail: 4, adherence: 4, audio: 4 },
  },
  veoLite: {
    id: 'google/veo-3.1-lite',
    name: 'Veo 3.1 Lite',
    bestFor: 'very natural real-world motion and the most reliable lip-sync for dialogue, with sound; 4, 6 or 8 seconds only; wide or tall only',
    resolution: '720p',
    // OpenRouter /videos/models (Nov 2026): duration_seconds_without_audio_720p 0.03, with_audio_720p 0.05
    usdPerSecond: 0.03,
    usdPerSecondAudio: 0.05,
    durations: [4, 6, 8],
    aspectRatios: ['16:9', '9:16'],
    seconds: 60,
    audio: true,
    audioParam: true,
    negativePromptProvider: 'google-vertex',
    acceptsImage: true,
    lastFrame: true,
    ratings: { realism: 5, motion: 5, cinematic: 4, animation: 3, detail: 4, adherence: 4, audio: 5 },
  },
  seedanceMini: {
    id: 'bytedance/seedance-2.0-mini',
    name: 'Seedance 2.0 Mini',
    bestFor: 'smooth cinematic camera moves and fine detail at 720p, with sound; product shots, ads, travel',
    resolution: '720p',
    usdPerSecond: 0.076,
    durations: range(4, 15),
    aspectRatios: ['16:9', '9:16', '1:1'],
    seconds: 95,
    audio: true,
    audioParam: true,
    acceptsImage: true,
    lastFrame: true,
    // Seen 27 Nov 2026: HTTP 400 "the input image may contain real person" for a user's photo
    realPeopleInPicture: false,
    ratings: { realism: 4, motion: 4, cinematic: 5, animation: 3, detail: 5, adherence: 4, audio: 3 },
  },
  seedanceFast: {
    id: 'bytedance/seedance-2.0-fast',
    name: 'Seedance 2.0 Fast',
    bestFor: 'cinematic motion with sound at a lower 480p resolution',
    resolution: '480p',
    usdPerSecond: 0.042,
    durations: range(4, 15),
    aspectRatios: ['16:9', '9:16', '1:1'],
    seconds: 100,
    audio: true,
    audioParam: true,
    acceptsImage: true,
    lastFrame: true,
    // Same ByteDance input filter as Seedance Mini
    realPeopleInPicture: false,
    ratings: { realism: 4, motion: 4, cinematic: 4, animation: 3, detail: 3, adherence: 4, audio: 3 },
  },
  wan3: {
    id: 'alibaba/wan-3.0',
    name: 'Wan 3.0',
    bestFor: 'animation, anime, cartoon and stylised art in motion, with sound (480p)',
    resolution: '480p',
    usdPerSecond: 0.05,
    durations: range(2, 30),
    aspectRatios: ['16:9', '9:16', '1:1'],
    seconds: 110,
    audio: true,
    audioParam: true,
    acceptsImage: true,
    lastFrame: true,
    ratings: { realism: 2, motion: 3, cinematic: 3, animation: 5, detail: 3, adherence: 3, audio: 4 },
  },
} satisfies Record<string, VideoModel>;

/**
 * Changes a clip Leo already made ("make the shirt red", "Hindi audio"): the clip itself goes to the
 * model, so everything the user did not mention stays. Kept out of VIDEO_MODELS: new clips are never
 * routed to it. Prices from OpenRouter /videos/models (16 Dec 2026); always with sound (the API
 * rejects generate_audio: false), so a silent clip gets its sound track removed afterwards.
 * VIDEO_MODEL_OVERRIDES='{"google/gemini-omni-1.2-flash":{"enabled":false}}' turns editing off
 * (a change is then a new clip of the same scene, as before).
 */
export const VIDEO_EDIT_MODEL: VideoModel & { lowRes: Pick<VideoModel, 'resolution' | 'usdPerSecond'> } = {
  id: 'google/gemini-omni-1.2-flash',
  name: 'Gemini Omni 1.2 Flash',
  bestFor: 'changing an existing clip',
  resolution: '720p',
  usdPerSecond: 0.0695,
  // Used when 720p is over the plan's budget (Free: a 4 s edit is $0.28 at 720p, $0.09 at 360p)
  lowRes: { resolution: '360p', usdPerSecond: 0.0232 },
  durations: range(3, 15),
  aspectRatios: ['16:9', '9:16'],
  seconds: 90,
  audio: true,
  audioParam: false,
  acceptsImage: true,
  ratings: { realism: 4, motion: 4, cinematic: 4, animation: 4, detail: 4, adherence: 4, audio: 4 },
};

/**
 * Backup for VIDEO_EDIT_MODEL, tried only when it fails and VIDEO_EDIT_GROK_BACKUP=true (Gemini Omni
 * failed every edit with "Storage is off for this project" from 21 Dec 2026). Same OpenRouter
 * request, task "edit" with the clip as the video_url. xAI docs (Dec 2026): the clip may be up to
 * 8.7 seconds; the result has the clip's own length, shape and resolution (at most 720p), so
 * duration, aspect_ratio and resolution are not sent. Price: OpenRouter /videos/models, 7 cents per
 * second at 720p. No generate_audio either: a silent clip gets its sound track removed afterwards.
 */
export const VIDEO_EDIT_BACKUP_MODEL: VideoModel = {
  id: 'x-ai/grok-imagine-video',
  name: 'Grok Imagine Video',
  bestFor: 'changing an existing clip when Gemini Omni fails',
  resolution: '720p',
  usdPerSecond: 0.07,
  durations: range(1, 8),
  aspectRatios: ['16:9', '9:16', '1:1'],
  seconds: 60,
  audio: true,
  audioParam: false,
  acceptsImage: true,
  ratings: { realism: 3, motion: 3, cinematic: 3, animation: 3, detail: 3, adherence: 3, audio: 3 },
};
// Longest clip the backup can change (xAI: "Source length up to 8.7 seconds")
const EDIT_BACKUP_MAX_SECONDS = 8.7;

/** VIDEO_EDIT_GROK_BACKUP=true: Grok changes the clip when Gemini Omni fails. false or unset: Gemini Omni only. */
export const editBackupEnabled = (env: Record<string, string | undefined> = process.env) => /^(true|1|yes|on)$/i.test((env.VIDEO_EDIT_GROK_BACKUP ?? '').trim());

/** One model's settings from VIDEO_MODEL_OVERRIDES; `enabled: false` takes it out of use. */
export type VideoModelOverride = Partial<Pick<VideoModel, 'usdPerSecond' | 'usdPerSecondAudio' | 'seconds' | 'audio' | 'bestFor'>> & {
  ratings?: Partial<VideoRatings>;
  enabled?: boolean;
};

/**
 * Prices, ratings and on/off per model from the environment, so a price change or a model that
 * keeps failing needs no code change:
 * VIDEO_MODEL_OVERRIDES='{"google/veo-3.1-lite":{"usdPerSecond":0.03,"ratings":{"motion":4}}}'.
 * Unknown ids and invalid values are ignored; the reasons are returned for the startup log.
 */
export function applyVideoModelOverrides(models: VideoModel[], raw: string | undefined): { models: VideoModel[]; warnings: string[] } {
  if (!raw?.trim()) return { models, warnings: [] };
  let parsed: Record<string, VideoModelOverride>;
  try {
    parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
  } catch (err) {
    return { models, warnings: [`VIDEO_MODEL_OVERRIDES is not valid JSON (${(err as Error).message}); ignored`] };
  }
  const warnings = Object.keys(parsed)
    .filter((id) => !models.some((m) => m.id === id))
    .map((id) => `VIDEO_MODEL_OVERRIDES: unknown model ${id}`);
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined);
  const out: VideoModel[] = [];
  for (const m of models) {
    const o = parsed[m.id];
    if (!o) {
      out.push(m);
      continue;
    }
    if (o.enabled === false) continue;
    const ratings = { ...m.ratings };
    for (const k of VIDEO_RATING_KEYS) {
      const v = num(o.ratings?.[k]);
      if (v !== undefined) ratings[k] = Math.min(5, v);
    }
    const usdPerSecond = num(o.usdPerSecond);
    const usdPerSecondAudio = num(o.usdPerSecondAudio);
    const seconds = num(o.seconds);
    out.push({
      ...m,
      ...(usdPerSecond !== undefined ? { usdPerSecond } : {}),
      ...(usdPerSecondAudio !== undefined ? { usdPerSecondAudio } : {}),
      ...(seconds !== undefined ? { seconds } : {}),
      // Sound only on a model that takes the generate_audio flag
      ...(typeof o.audio === 'boolean' ? { audio: o.audio && m.audioParam } : {}),
      ...(typeof o.bestFor === 'string' && o.bestFor.trim() ? { bestFor: o.bestFor.trim() } : {}),
      ratings,
    });
  }
  return { models: out, warnings };
}

const overridden = applyVideoModelOverrides([...Object.values(VIDEO_MODELS), VIDEO_EDIT_MODEL], process.env.VIDEO_MODEL_OVERRIDES);
export const VIDEO_MODEL_OVERRIDE_WARNINGS = overridden.warnings;
// VIDEO_MODELS.x and the list share the same (overridden) objects
for (const m of overridden.models) {
  const target = [...Object.values(VIDEO_MODELS), VIDEO_EDIT_MODEL].find((v) => v.id === m.id);
  if (target) Object.assign(target, m);
}
// false when VIDEO_MODEL_OVERRIDES turns the edit model off
export const VIDEO_EDITING_ENABLED = overridden.models.some((m) => m.id === VIDEO_EDIT_MODEL.id);
export const VIDEO_MODEL_LIST: VideoModel[] = overridden.models
  .filter((m) => m.id !== VIDEO_EDIT_MODEL.id)
  .map((m) => Object.values(VIDEO_MODELS).find((v) => v.id === m.id) ?? m);

/** Most money one video may cost per plan (env VIDEO_MAX_COST_FREE_USD / VIDEO_MAX_COST_PRO_USD); guests get none. */
export function videoBudgetUsd(tier: UserTier, env: Record<string, string | undefined> = process.env): number {
  const n = (v: string | undefined, d: number) => (v !== undefined && v !== '' && Number.isFinite(Number(v)) ? Number(v) : d);
  if (tier === 'pro') return n(env.VIDEO_MAX_COST_PRO_USD, 0.8);
  if (tier === 'free') return n(env.VIDEO_MAX_COST_FREE_USD, 0.2);
  return 0;
}


/** Longest clip per plan, in seconds. */
export const maxVideoSeconds = (tier: UserTier) => (tier === 'pro' ? 10 : 5);

/**
 * The length this model can make closest to what was asked, without going over `max` when it can
 * help it. Equally close: the shorter (cheaper) one, or the longer one when the user wrote the
 * length (`longerOnTie`): "5 second" on Pro gave 4 seconds from a model that makes 4, 6 or 8 (Dec 2026).
 */
export function closestDuration(model: VideoModel, wanted: number, max: number, longerOnTie = false): number {
  const fits = model.durations.filter((d) => d <= max);
  const pool = fits.length ? fits : [Math.min(...model.durations)];
  return pool.reduce((best, d) => {
    const diff = Math.abs(d - wanted) - Math.abs(best - wanted);
    return diff < 0 || (diff === 0 && longerOnTie && d > best) ? d : best;
  });
}

/**
 * How long this model makes the clip for this plan: a length the user wrote rounds up on a tie.
 * An edit keeps the length of the clip it changes, whatever the plan's limit for new clips.
 */
export const clipSeconds = (model: VideoModel, plan: { seconds: number; askedSeconds?: number; previous?: 'edit' | 'continue' | 'redo' }, tier: UserTier) =>
  plan.previous === 'edit'
    ? closestDuration(model, plan.seconds, Infinity)
    : closestDuration(model, plan.seconds, maxVideoSeconds(tier), plan.askedSeconds !== undefined);

/**
 * Estimated price of a clip. `audio` undefined = the most the clip could cost (budget checks made
 * before it is known whether sound is wanted); true / false = with / without sound.
 */
export const videoCostUsd = (model: VideoModel, seconds: number, audio?: boolean) =>
  (audio === false || !model.audio ? model.usdPerSecond : (model.usdPerSecondAudio ?? model.usdPerSecond)) * seconds;

/** The shape this model supports closest to the one asked for. */
export function closestVideoAspect(model: VideoModel, wanted: VideoAspectRatio): VideoAspectRatio {
  if (model.aspectRatios.includes(wanted)) return wanted;
  // A square request on a wide/tall-only model: wide is the safer frame
  return model.aspectRatios[0];
}

/** Models this plan can afford for a clip of `seconds` (each at the length it would actually make). */
export function affordableVideoModels(tier: UserTier, seconds: number, fromImage = false, audio?: boolean, longerOnTie = false): VideoModel[] {
  const budget = videoBudgetUsd(tier);
  const max = maxVideoSeconds(tier);
  return VIDEO_MODEL_LIST.filter((m) => (!fromImage || m.acceptsImage) && videoCostUsd(m, closestDuration(m, seconds, max, longerOnTie), audio) <= budget + 1e-9);
}

/**
 * The model that changes a clip of `seconds` for this plan: 720p when the budget allows, else 360p.
 * Undefined when neither fits or editing is turned off.
 */
export function editVideoModel(tier: UserTier, seconds: number): VideoModel | undefined {
  if (!VIDEO_EDITING_ENABLED) return undefined;
  const budget = videoBudgetUsd(tier);
  const { lowRes, ...model } = VIDEO_EDIT_MODEL;
  const length = closestDuration(model, seconds, Infinity);
  return [model, { ...model, ...lowRes, usdPerSecondAudio: undefined }].find((m) => videoCostUsd(m, length) <= budget + 1e-9);
}

/**
 * The models to try for a change to a clip of `seconds`, in order: Gemini Omni (editVideoModel),
 * then Grok when VIDEO_EDIT_GROK_BACKUP=true, the clip is short enough for it and the plan's
 * budget covers it. Empty when editing is turned off.
 */
export function editVideoModels(tier: UserTier, seconds: number, env: Record<string, string | undefined> = process.env): VideoModel[] {
  const first = editVideoModel(tier, seconds);
  if (!first) return [];
  const backup = VIDEO_EDIT_BACKUP_MODEL;
  const fits = editBackupEnabled(env) && seconds <= EDIT_BACKUP_MAX_SECONDS && videoCostUsd(backup, closestDuration(backup, seconds, Infinity)) <= videoBudgetUsd(tier) + 1e-9;
  return fits ? [first, backup] : [first];
}

export const findVideoModel = (id: string) => VIDEO_MODEL_LIST.find((m) => m.id === id);
