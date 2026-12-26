import type { UserTier } from '../llm/llm.types.js';

/**
 * What kind of picture the user wants:
 *  - photo: realistic photos, portraits, products, scenes
 *  - text: the image must contain readable words (posters, thumbnails, quotes, infographics, cards)
 *  - illustration: art, anime, cartoon, painting, 3D, fantasy
 *  - logo: logos, icons, stickers, flat brand marks
 *  - edit: change a picture the user gave (remove background, restyle, add or replace things)
 */
export const IMAGE_STYLES = ['photo', 'text', 'illustration', 'logo', 'edit'] as const;
export type ImageStyle = (typeof IMAGE_STYLES)[number];

// Shapes the planner chooses from (each model gets the closest shape it supports)
export const ASPECT_RATIOS = ['1:1', '16:9', '9:16', '4:3', '3:4'] as const;
export type AspectRatio = (typeof ASPECT_RATIOS)[number];

export interface ImageModel {
  id: string; // exact OpenRouter image model id
  name: string;
  // What the planner reads when it picks a model for a prompt
  bestFor: string;
  // Measured on 26 Oct 2026 (one 1:1 image at ~1K through OpenRouter): price and time
  estCostUsd: number;
  seconds: number;
  // Accepts pictures to edit / use as references
  acceptsImages: boolean;
  // Shapes this model supports (others are mapped to the closest one)
  aspectRatios: string[];
  // Extra request fields (resolution tier, quality)
  params: Record<string, string>;
  // Bigger sizes, biggest first, for a picture that must be big to look sharp (a group photo or a
  // crowd): the largest one the plan's budget covers is used
  largerResolutions?: { resolution: string; estCostUsd: number }[];
  // Can return a transparent background (logos, stickers)
  transparent?: boolean;
  // Price and time estimated from OpenRouter's per-token price, not yet measured (7 Dec 2026)
  estimated?: boolean;
  // No longer listed by OpenRouter (7 Dec 2026): kept so old logs still name it, never chosen
  retired?: boolean;
}

const COMMON = ['1:1', '16:9', '9:16', '4:3', '3:4', '3:2', '2:3'];

const MODELS = {
  gpt26Sunburst: { id: 'openai/gpt-image-2.6-sunburst', name: 'GPT Image 2.6 Sunburst', bestFor: 'the most precise pictures: follows complex prompts, excellent readable text (posters, banners, thumbnails, menus, infographics), product shots, edits', estCostUsd: 0.014, seconds: 25, acceptsImages: true, aspectRatios: [...COMMON, '21:9'], params: { quality: 'medium' }, transparent: true, estimated: true },
  gpt26Flare: { id: 'openai/gpt-image-2.6-flare', name: 'GPT Image 2.6 Flare', bestFor: 'fast designs with clean typography: logos, wordmarks, cards, memes, text-heavy layouts', estCostUsd: 0.014, seconds: 17, acceptsImages: true, aspectRatios: [...COMMON, '21:9'], params: { quality: 'medium' }, transparent: true, estimated: true },
  mai27: { id: 'microsoft/mai-image-2.7', name: 'MAI Image 2.7', bestFor: 'product and fashion shots, virtual try-on, edits that change clothes, backgrounds or lighting', estCostUsd: 0.035, seconds: 29, acceptsImages: true, aspectRatios: COMMON, params: {}, estimated: true },
  grok2: { id: 'x-ai/grok-imagine-image-2.0', name: 'Grok Imagine Image 2.0', bestFor: 'fast photorealistic pictures, people, portraits, dramatic lighting', estCostUsd: 0.04, seconds: 8, acceptsImages: true, aspectRatios: COMMON, params: { resolution: '1K' }, estimated: true },
  seedream55: { id: 'bytedance-seed/seedream-5-5', name: 'Seedream 5.5', bestFor: 'strong all-rounder at low cost: menus, infographics, maps, packshots, removed backgrounds, game assets', estCostUsd: 0.02, seconds: 15, acceptsImages: true, aspectRatios: COMMON, params: { resolution: '1K' }, estimated: true },
  qwen3Pro: { id: 'qwen/qwen-image-3-pro', name: 'Qwen Image 3 Pro', bestFor: 'pictures with a lot of text, also Hindi / Chinese scripts, calligraphy, brochures, presentation slides', estCostUsd: 0.04, seconds: 35, acceptsImages: true, aspectRatios: COMMON, params: { resolution: '1K' }, estimated: true },
  muse: { id: 'meta/muse-image', name: 'Meta Muse Image', bestFor: 'cheap everyday pictures, street and lifestyle photos', estCostUsd: 0.01, seconds: 15, acceptsImages: true, aspectRatios: COMMON, params: {}, estimated: true },
  gptSunburst: { id: 'openai/gpt-image-2.5-sunburst', name: 'GPT Image 2.5 Sunburst', bestFor: 'precise, detailed pictures that follow complex prompts; excellent readable text (posters, thumbnails, signs, infographics); logos; edits', estCostUsd: 0.014, seconds: 25, acceptsImages: true, aspectRatios: [...COMMON, '21:9'], params: { quality: 'medium' }, transparent: true },
  gptFlare: { id: 'openai/gpt-image-2.5-flare', name: 'GPT Image 2.5 Flare', bestFor: 'fast everyday pictures of good quality, clear text, simple edits', estCostUsd: 0.014, seconds: 17, acceptsImages: true, aspectRatios: [...COMMON, '21:9'], params: { quality: 'medium' }, transparent: true },
  gptImage2: { id: 'openai/gpt-image-2', name: 'GPT Image 2', bestFor: 'high-fidelity pictures and edits with accurate text and fine detail', estCostUsd: 0.053, seconds: 45, acceptsImages: true, aspectRatios: [...COMMON, '21:9'], params: { quality: 'medium' } },
  gptMini: { id: 'openai/gpt-image-1-mini', name: 'GPT Image 1 Mini', bestFor: 'cheap, quick pictures with decent text; square or classic photo shapes only', estCostUsd: 0.009, seconds: 14, acceptsImages: true, aspectRatios: ['1:1', '3:2', '2:3'], params: { quality: 'medium' }, transparent: true, retired: true },
  nanoBanana: { id: 'google/gemini-nano-banana-2.1', name: 'Nano Banana 2.1', bestFor: 'realistic photos and people; the best at editing a user’s photo while keeping faces and details the same', estCostUsd: 0.037, seconds: 17, acceptsImages: true, aspectRatios: [...COMMON, '21:9'], params: { resolution: '1K' },
    // OpenRouter lists 1K, 2K and 4K for it (24 Dec 2026). Prices estimated from its $0.00003 per
    // picture token and Google's tokens per size (2K 1,680, 4K 3,780 vs 1,120 at 1K), scaled to the
    // $0.0498 one 1K picture really cost
    largerResolutions: [{ resolution: '4K', estCostUsd: 0.17 }, { resolution: '2K', estCostUsd: 0.075 }] },
  geminiFlashImage: { id: 'google/gemini-3.1-flash-image', name: 'Nano Banana 2', bestFor: 'top-quality photos and edits with strong world knowledge (places, food, products)', estCostUsd: 0.067, seconds: 11, acceptsImages: true, aspectRatios: [...COMMON, '21:9'], params: { resolution: '1K' } },
  geminiLite: { id: 'google/gemini-3.1-flash-lite-image', name: 'Nano Banana 2 Lite', bestFor: 'the fastest pictures (about 4 seconds); quick drafts and simple scenes', estCostUsd: 0.034, seconds: 4, acceptsImages: true, aspectRatios: [...COMMON, '21:9'], params: { resolution: '1K' } },
  grokQuality: { id: 'x-ai/grok-imagine-image-quality', name: 'Grok Imagine Quality', bestFor: 'fast photorealistic pictures (about 7 seconds), dramatic lighting, people and places', estCostUsd: 0.05, seconds: 7, acceptsImages: true, aspectRatios: COMMON, params: { resolution: '1K' }, retired: true },
  seedreamPro: { id: 'bytedance-seed/seedream-5-0-pro', name: 'Seedream 5.0 Pro', bestFor: 'rich, professional photos and illustrations, complex scenes with many people or objects', estCostUsd: 0.045, seconds: 33, acceptsImages: true, aspectRatios: COMMON, params: { resolution: '1K' } },
  seedreamFlash: { id: 'bytedance-seed/seedream-5-0-flash', name: 'Seedream 5.0 Flash', bestFor: 'good all-round photos and illustrations at low cost', estCostUsd: 0.018, seconds: 11, acceptsImages: true, aspectRatios: COMMON, params: { resolution: '1K' } },
  fluxPro: { id: 'black-forest-labs/flux-3-image', name: 'FLUX 3', bestFor: 'artistic illustrations, concept art, fantasy, painterly and cinematic styles', estCostUsd: 0.048, seconds: 30, acceptsImages: true, aspectRatios: COMMON, params: { resolution: '1K' } },
  fluxKlein: { id: 'black-forest-labs/flux-3-image-klein', name: 'FLUX 3 Klein', bestFor: 'cheap, fast illustrations and art styles (watercolour, cartoon, anime)', estCostUsd: 0.009, seconds: 11, acceptsImages: true, aspectRatios: COMMON, params: { resolution: '1K' } },
  kreaLarge: { id: 'krea/krea-2-large', name: 'Krea 2 Large', bestFor: 'textured, cinematic, raw photographic and artistic looks', estCostUsd: 0.06, seconds: 36, acceptsImages: true, aspectRatios: ['1:1', '4:3', '3:2', '16:9', '2:3', '9:16'], params: { resolution: '1K' } },
  kreaMedium: { id: 'krea/krea-2-medium', name: 'Krea 2 Medium', bestFor: 'consistent, clean pictures for many uses, graphic design', estCostUsd: 0.03, seconds: 21, acceptsImages: true, aspectRatios: ['1:1', '4:3', '3:2', '16:9', '2:3', '9:16'], params: { resolution: '1K' } },
  kreaTurbo: { id: 'krea/krea-2-medium-turbo', name: 'Krea 2 Turbo', bestFor: 'cheap graphic-design style pictures, quick iterations', estCostUsd: 0.015, seconds: 17, acceptsImages: true, aspectRatios: ['1:1', '4:3', '3:2', '16:9', '2:3', '9:16'], params: { resolution: '1K' } },
  maiImage: { id: 'microsoft/mai-image-2.6', name: 'MAI Image 2.6', bestFor: 'design-ready visuals, marketing images, product shots', estCostUsd: 0.039, seconds: 29, acceptsImages: true, aspectRatios: COMMON, params: {} },
  maiFlash: { id: 'microsoft/mai-image-2.6-flash', name: 'MAI Image 2.6 Flash', bestFor: 'cheap design and marketing visuals, product shots', estCostUsd: 0.02, seconds: 16, acceptsImages: true, aspectRatios: COMMON, params: {} },
  qwenPro: { id: 'qwen/qwen-image-2.1-pro', name: 'Qwen Image 2.1 Pro', bestFor: 'pictures with a lot of text (including Hindi/Chinese scripts), infographics, edits', estCostUsd: 0.046, seconds: 35, acceptsImages: true, aspectRatios: COMMON, params: { resolution: '1K' } },
  qwenTurbo: { id: 'qwen/qwen-image-2.1-turbo', name: 'Qwen Image 2.1 Turbo', bestFor: 'cheap pictures with text, cheap edits of a user’s photo', estCostUsd: 0.0184, seconds: 28, acceptsImages: true, aspectRatios: COMMON, params: { resolution: '1K' } },
  recraft: { id: 'recraft/recraft-v4.1', name: 'Recraft 4.1', bestFor: 'logos, icons, brand marks, flat graphics, stickers, clean vector-like designs', estCostUsd: 0.035, seconds: 9, acceptsImages: true, aspectRatios: ['1:1', '4:3', '3:4', '16:9', '9:16'], params: {} },
  recraftFlash: { id: 'recraft/recraft-v4.1-flash', name: 'Recraft 4.1 Flash', bestFor: 'very cheap logos, icons and simple flat graphics (weak at detailed scenes)', estCostUsd: 0.007, seconds: 5, acceptsImages: false, aspectRatios: ['1:1', '4:3', '3:4', '16:9', '9:16'], params: {} },
} satisfies Record<string, ImageModel>;

/** Every model, retired ones included (old request logs name them). */
export const ALL_IMAGE_MODELS: ImageModel[] = Object.values(MODELS);
/** The models Leo may call: the ones OpenRouter still lists (7 Dec 2026). */
export const IMAGE_MODELS: ImageModel[] = ALL_IMAGE_MODELS.filter((m) => !m.retired);
export const IMAGE_MODEL_IDS = IMAGE_MODELS.map((m) => m.id);
/** The callable models by id (retired ones are not in it). */
export const IMAGE_MODEL_BY_ID = new Map(IMAGE_MODELS.map((m) => [m.id, m]));

/**
 * Best first for each kind of picture: the backup order, and the choice when the planner
 * can't pick. Ranked from the benchmark (quality seen, price, speed).
 */
const M = MODELS;
export const IMAGE_MODELS_BY_STYLE: Record<ImageStyle, ImageModel[]> = {
  photo: [M.nanoBanana, M.geminiFlashImage, M.grok2, M.seedreamPro, M.gpt26Sunburst, M.gptSunburst, M.seedream55, M.maiFlash, M.seedreamFlash, M.muse, M.fluxKlein],
  text: [M.gpt26Sunburst, M.gptSunburst, M.gptImage2, M.qwen3Pro, M.qwenPro, M.gpt26Flare, M.gptFlare, M.seedream55, M.qwenTurbo],
  illustration: [M.fluxPro, M.seedreamPro, M.kreaMedium, M.gpt26Sunburst, M.gptSunburst, M.seedream55, M.seedreamFlash, M.kreaTurbo, M.fluxKlein],
  logo: [M.recraft, M.gpt26Sunburst, M.gptSunburst, M.gpt26Flare, M.gptFlare, M.kreaTurbo, M.recraftFlash],
  edit: [M.nanoBanana, M.geminiFlashImage, M.gpt26Sunburst, M.gptSunburst, M.mai27, M.qwenPro, M.seedream55, M.seedreamFlash, M.qwenTurbo, M.fluxKlein],
};

// Realistic photos of people and edits of a user's photo are where cheap models look clearly worse,
// so free users get a little more for those (Nano Banana 2.1); logos, art and text stay cheap
const PHOTO_STYLES: ReadonlySet<ImageStyle> = new Set(['photo', 'edit']);

/**
 * Highest expected price of one image per plan (USD). Guests can't create images.
 * Free: IMAGE_MAX_COST_FREE_USD ($0.02), or IMAGE_MAX_COST_FREE_PHOTO_USD ($0.04) for photos and edits.
 */
export function imageBudgetUsd(tier: UserTier, env: Record<string, string | undefined> = process.env, style?: ImageStyle): number {
  const num = (v: string | undefined, fallback: number) => (v !== undefined && v !== '' && Number.isFinite(Number(v)) ? Number(v) : fallback);
  if (tier === 'pro') return num(env.IMAGE_MAX_COST_PRO_USD, 0.1);
  if (tier === 'free') {
    const base = num(env.IMAGE_MAX_COST_FREE_USD, 0.02);
    // Never below the general budget, so lowering the photo one can't take models away
    return style && PHOTO_STYLES.has(style) ? Math.max(base, num(env.IMAGE_MAX_COST_FREE_PHOTO_USD, 0.04)) : base;
  }
  return 0;
}

/** Every model this plan can use for this request (all of them must accept a picture to edit one). */
export function affordableImageModels(tier: UserTier, editing: boolean, budgetUsd = imageBudgetUsd(tier, process.env, editing ? 'edit' : undefined)): ImageModel[] {
  const pool = IMAGE_MODELS.filter((m) => m.estCostUsd <= budgetUsd && (!editing || m.acceptsImages));
  // Never leave a paying user empty-handed: the cheapest suitable model
  return pool.length ? pool : [...IMAGE_MODELS].filter((m) => !editing || m.acceptsImages).sort((a, b) => a.estCostUsd - b.estCostUsd).slice(0, 1);
}

/** The ranked models for this kind of picture and plan: the best affordable one first, then backups. */
export function pickImageModels(style: ImageStyle, tier: UserTier, budgetUsd = imageBudgetUsd(tier, process.env, style)): ImageModel[] {
  const allowed = new Set(affordableImageModels(tier, style === 'edit', budgetUsd).map((m) => m.id));
  const ranked = IMAGE_MODELS_BY_STYLE[style].filter((m) => allowed.has(m.id));
  return ranked.length ? ranked : affordableImageModels(tier, style === 'edit', budgetUsd);
}

// Photos and edits in the chat: Nano Banana 2.1 first, GPT Image 2.6 Sunburst its backup (25 Dec 2026).
// The benchmark put GPT first for 44 of 46 kinds of photo, most of them ties won on its listed price
// ($0.014), though both cost about $0.04 a picture
const PHOTO_MODEL_ORDER = [MODELS.nanoBanana.id, MODELS.gpt26Sunburst.id];

/** For a photo or an edit: Nano Banana 2.1 first, then GPT Image 2.6 Sunburst, the others in their order. Other kinds unchanged. */
export function photoModelsFirst<T>(style: ImageStyle, items: T[], idOf: (item: T) => string): T[] {
  if (!PHOTO_STYLES.has(style)) return items;
  const rank = (item: T) => {
    const i = PHOTO_MODEL_ORDER.indexOf(idOf(item));
    return i === -1 ? PHOTO_MODEL_ORDER.length : i;
  };
  // A stable sort: the other models keep their order
  return [...items].sort((a, b) => rank(a) - rank(b));
}

export const findImageModel = (id: string) => IMAGE_MODELS.find((m) => m.id === id);

/** The biggest size of this model the budget covers, for a picture that must be big; undefined: its usual size. */
export function largestResolution(model: ImageModel, budgetUsd: number): string | undefined {
  return model.largerResolutions?.find((r) => r.estCostUsd <= budgetUsd + 1e-9)?.resolution;
}

/** The supported shape closest to the one asked for (e.g. 16:9 → 3:2 on a model without 16:9). */
export function closestAspect(model: ImageModel, wanted: string): string {
  if (model.aspectRatios.includes(wanted)) return wanted;
  const ratio = (s: string) => {
    const [w, h] = s.split(':').map(Number);
    return w / h;
  };
  const target = ratio(wanted);
  return [...model.aspectRatios].sort((a, b) => Math.abs(Math.log(ratio(a) / target)) - Math.abs(Math.log(ratio(b) / target)))[0];
}
