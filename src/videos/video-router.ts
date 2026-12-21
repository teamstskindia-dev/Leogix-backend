import type { UserTier } from '../llm/llm.types.js';
import {
  affordableVideoModels,
  closestDuration,
  maxVideoSeconds,
  VIDEO_RATING_KEYS,
  videoCostUsd,
  type VideoAspectRatio,
  type VideoModel,
  type VideoRatings,
} from './video-models.js';

export type VideoStyle = 'realistic' | 'cinematic' | 'animation' | 'stylised';
export type VideoNeed = keyof VideoRatings;

/**
 * What the clip must get right, read from the request by the planner (or by word rules when the
 * planner is unavailable). The router picks a model from it, the prompt adapter writes exclusions
 * from it, and the quality check tests the finished clip against it.
 */
export interface VideoRequirements {
  subject: string;
  action: string;
  camera: string;
  setting: string;
  style: VideoStyle;
  // Short, checkable things the clip must show ("a red umbrella", "the girl waves")
  mustShow: string[];
  // Things the user said must NOT appear
  avoid: string[];
  // simple: an everyday clip; detailed: an ad, invitation, product or travel shot, many details
  complexity: 'simple' | 'detailed';
  // What matters most for this clip, most important first
  priorities: VideoNeed[];
}

/** Pass rate of the quality checks per model, from the analytics (only used with enough samples). */
export type VideoModelStats = Map<string, { samples: number; passRate: number }>;

export interface RouteInput {
  tier: UserTier;
  seconds: number;
  // The length was written by the user: a model that makes exactly that length is preferred
  exactLength: boolean;
  audio: boolean;
  fromImage: boolean;
  // The picture is also sent as the last frame (a face put into Leo's clip): a model that can't
  // take a last frame is only a backup
  lastFrame?: boolean;
  aspectRatio: VideoAspectRatio;
  requirements: VideoRequirements;
  stats?: VideoModelStats;
  minPassRate?: number;
  minSamples?: number;
  // Leave these models out (e.g. the one whose clip just failed the quality check)
  exclude?: string[];
  // Most this clip may cost (default: the plan's per-video budget)
  maxCostUsd?: number;
  // Each model's score (0-10) for the kind of clip this is (video prompt types, pgvector): among the
  // models that can make the clip, the higher score goes first
  typeScores?: Record<string, number>;
  // The kind of clip, for the reason in the logs
  typeName?: string;
}

export interface RouteDecision {
  ranked: VideoModel[];
  // Rating each need requires
  needs: Partial<Record<VideoNeed, number>>;
  reason: string;
}

const STYLE_WORDS: [VideoStyle, RegExp][] = [
  ['animation', /\b(anime|cartoon|animated|animation|3d animation|pixar|disney style|clay(?:mation)?|chibi|kawaii|comic|doodle)\b/i],
  ['stylised', /\b(watercolou?r|oil painting|pixel art|low poly|sketch|illustrat\w*|surreal|fantasy art|vaporwave)\b/i],
  ['cinematic', /\b(cinematic|drone|aerial|commercial|advert\w*|\bad\b|product shot|travel|trailer|film(?:ic)?|slow motion|dolly|tracking shot|wedding|invitation)\b/i],
];

/**
 * Requirements from the words alone (the planner is down, or did not send them): style from
 * keywords, "detailed" for long requests; no checkable must-show items.
 */
export function requirementsFromText(text: string, audio: boolean): VideoRequirements {
  const style = STYLE_WORDS.find(([, re]) => re.test(text))?.[0] ?? 'realistic';
  const words = text.trim().split(/\s+/).filter(Boolean).length;
  const complexity = words > 30 || (text.match(/,/g)?.length ?? 0) >= 4 ? 'detailed' : 'simple';
  return {
    subject: '',
    action: '',
    camera: '',
    setting: '',
    style,
    mustShow: [],
    avoid: [],
    complexity,
    priorities: defaultPriorities(style, audio),
  };
}

function defaultPriorities(style: VideoStyle, audio: boolean): VideoNeed[] {
  const base: VideoNeed[] =
    style === 'animation' ? ['animation'] : style === 'cinematic' ? ['cinematic', 'realism'] : style === 'stylised' ? ['adherence'] : ['realism'];
  return audio ? ['audio', ...base] : base;
}

/** Cleans the planner's "requirements" object; anything missing comes from the word rules. */
export function parseRequirements(raw: unknown, text: string, audio: boolean): VideoRequirements {
  const fallback = requirementsFromText(text, audio);
  if (!raw || typeof raw !== 'object') return fallback;
  const r = raw as Record<string, unknown>;
  const str = (v: unknown, max = 160) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
  const list = (v: unknown, n: number) =>
    Array.isArray(v) ? [...new Set(v.filter((x): x is string => typeof x === 'string').map((x) => x.trim().slice(0, 80)).filter(Boolean))].slice(0, n) : [];
  const style = (['realistic', 'cinematic', 'animation', 'stylised'] as const).find((s) => s === r.style) ?? fallback.style;
  const priorities = list(r.priorities, 4).filter((p): p is VideoNeed => (VIDEO_RATING_KEYS as readonly string[]).includes(p));
  return {
    subject: str(r.subject),
    action: str(r.action),
    camera: str(r.camera),
    setting: str(r.setting),
    style,
    mustShow: list(r.must_show ?? r.mustShow, 5),
    avoid: list(r.avoid, 6),
    complexity: r.complexity === 'detailed' || r.complexity === 'simple' ? r.complexity : fallback.complexity,
    priorities: priorities.length ? (audio && !priorities.includes('audio') ? ['audio', ...priorities] : priorities) : defaultPriorities(style, audio),
  };
}

/**
 * The rating each need requires. A simple clip needs a solid all-rounder (3); a detailed one needs
 * a strong model (4) in what it asks for. Animation always needs a model made for it.
 */
export function requiredRatings(req: VideoRequirements, audio: boolean): Partial<Record<VideoNeed, number>> {
  const bar = req.complexity === 'detailed' ? 4 : 3;
  const needs: Partial<Record<VideoNeed, number>> = { adherence: bar };
  // Real-looking people, animals and action need a strong realistic model even for a simple
  // request (owner's call, 28 Nov 2026): Veo, not the cheapest all-rounder
  if (req.style === 'realistic') {
    needs.realism = 4;
    needs.motion = 4;
  }
  if (req.style === 'cinematic') {
    needs.cinematic = bar;
    needs.realism = 4;
  }
  if (req.style === 'animation') needs.animation = 4;
  if (req.complexity === 'detailed' || req.mustShow.length >= 4) needs.detail = Math.max(needs.detail ?? 0, bar);
  for (const p of req.priorities) needs[p] = Math.max(needs[p] ?? 0, p === 'animation' ? 4 : bar);
  if (audio) needs.audio = 4;
  else delete needs.audio;
  return needs;
}

/** 0..1: how much of what the clip needs the model has (1 = meets every need). */
function fit(model: VideoModel, needs: Partial<Record<VideoNeed, number>>): number {
  const entries = Object.entries(needs) as [VideoNeed, number][];
  if (!entries.length) return 1;
  return entries.reduce((s, [k, req]) => s + Math.min(model.ratings[k] / req, 1), 0) / entries.length;
}

/**
 * Picks the models to try, best first: among the models this plan can afford that meet every need
 * (and whose checked clips have not been failing), the one with the highest score for this kind of
 * clip (video prompt types) when scores are given, else the cheapest; equal prices (within 5%) go to
 * the better fit, then the faster model. When none meets every need, the best fit within budget.
 * A length the user wrote is matched exactly when a suitable model can.
 */
export function routeVideo(input: RouteInput): RouteDecision {
  const { tier, audio, fromImage, requirements } = input;
  const max = maxVideoSeconds(tier);
  const wanted = Math.min(input.seconds, max);
  const needs = requiredRatings(requirements, audio);
  const budget = input.maxCostUsd;
  const pool = affordableVideoModels(tier, wanted, fromImage, audio, input.exactLength).filter((m) => {
    if (input.exclude?.includes(m.id)) return false;
    return budget === undefined || videoCostUsd(m, closestDuration(m, wanted, max, input.exactLength), audio) <= budget + 1e-9;
  });
  const failing = (m: VideoModel) => {
    const s = input.stats?.get(m.id);
    return !!s && s.samples >= (input.minSamples ?? 20) && s.passRate < (input.minPassRate ?? 0.6);
  };
  const info = pool.map((m) => {
    const made = closestDuration(m, wanted, max, input.exactLength);
    const cost = videoCostUsd(m, made, audio);
    return {
      m,
      cost,
      // Compared per second: a model is not "cheaper" just because it makes a shorter clip
      rate: cost / made,
      fit: fit(m, needs),
      // A written length: exact only. The default 5 s: a second either way is fine.
      lengthOk: input.exactLength ? made === wanted : Math.abs(made - wanted) <= 1,
      // A wide/tall-only model for a square clip crops the frame
      shapeOk: m.aspectRatios.includes(input.aspectRatio),
      // Sound asked for: only a model that makes it counts as suitable
      soundOk: !audio || m.audio,
      // A user's photo usually shows a real person: a model that refuses those is only a backup
      pictureOk: !fromImage || m.realPeopleInPicture !== false,
      frameOk: !input.lastFrame || !!m.lastFrame,
      failing: failing(m),
    };
  });
  const suitable = (x: (typeof info)[number]) => x.fit >= 1 - 1e-9 && x.soundOk && x.pictureOk && x.frameOk && !x.failing;
  // Scores closer than this count as equal (then price and the other rules decide)
  const SCORE_TIE = 0.25;
  const scoreOf = (m: VideoModel) => input.typeScores?.[m.id];
  const byPrice = (a: (typeof info)[number], b: (typeof info)[number]) => {
    // The best model for this kind of clip (pgvector), when both have a score that differs enough
    const sa = scoreOf(a.m);
    const sb = scoreOf(b.m);
    if (sa !== undefined && sb !== undefined && Math.abs(sa - sb) >= SCORE_TIE) return sb - sa;
    if (requirements.style === 'realistic' || requirements.style === 'cinematic') {
      const realismDiff = (b.m.ratings.realism ?? 0) - (a.m.ratings.realism ?? 0);
      if (realismDiff !== 0) return realismDiff;
    }
    const close = Math.abs(a.rate - b.rate) <= 0.05 * Math.max(a.rate, b.rate);
    if (!close) return a.rate - b.rate;
    if (a.fit !== b.fit) return b.fit - a.fit;
    return a.m.seconds - b.m.seconds;
  };
  const ordered = [...info].sort((a, b) => {
    // Sound wanted: models that make it always come first (the others are only a backup)
    if (a.soundOk !== b.soundOk) return a.soundOk ? -1 : 1;
    // A face put into Leo's clip: models that keep it to the last frame come first
    if (a.frameOk !== b.frameOk) return a.frameOk ? -1 : 1;
    const sa = suitable(a);
    const sb = suitable(b);
    if (sa !== sb) return sa ? -1 : 1;
    // Neither meets every need: the closer fit first
    if (!sa && Math.abs(a.fit - b.fit) > 1e-9) return b.fit - a.fit;
    if (a.lengthOk !== b.lengthOk) return a.lengthOk ? -1 : 1;
    if (a.shapeOk !== b.shapeOk) return a.shapeOk ? -1 : 1;
    return byPrice(a, b);
  });
  const first = ordered[0];
  const needText = Object.entries(needs)
    .map(([k, v]) => `${k}>=${v}`)
    .join(' ');
  const reason = first
    ? `${suitable(first) ? 'cheapest suitable' : 'best available fit'} for ${requirements.style}/${requirements.complexity} (${needText}): ${first.m.name} ~$${first.cost.toFixed(2)}` +
      (first.failing ? ' (low recent pass rate)' : '') +
      (input.typeName ? ` [type: ${input.typeName}${scoreOf(first.m) !== undefined ? `, score ${scoreOf(first.m)}` : ''}]` : '')
    : 'no affordable model';
  return { ranked: ordered.map((x) => x.m), needs, reason };
}
