import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { OpenRouterClient } from '../llm/openrouter.client.js';
import { ROUTING_CONFIG, type RoutingConfig } from '../llm/config/routing.config.js';
import { mediaPlannerModel } from '../images/image-generation.service.js';
import { extractFrames } from './video-frames.js';
import { ffmpegPath } from './gif.js';
import { loadVideoIntelligenceConfig, VIDEO_INTELLIGENCE_CONFIG, type VideoIntelligenceConfig } from './video-intelligence.config.js';
import type { VideoRequirements } from './video-router.js';

export interface QualityCheck {
  // subject | action | scene | style | camera | motion | artifacts | avoid | must_1…must_5
  id: string;
  label: string;
  passed: boolean;
  severity: 'critical' | 'minor';
  // What is wrong, in a few words
  issue?: string;
  // One instruction for the generator that would correct it
  fix?: string;
}

export interface VideoQualityReport {
  // false: no check was made (turned off, no ffmpeg, the vision model failed); `skipped` says why
  evaluated: boolean;
  skipped?: string;
  // 0-100, from the vision model
  score: number;
  passed: boolean;
  checks: QualityCheck[];
  // Critical misses worth a paid retry (camera / motion only when VIDEO_RETRY_ON_MOTION is on)
  retryable: QualityCheck[];
  model?: string;
  costUsd?: number;
  latencyMs: number;
}

export interface QualityInput {
  requestId: string;
  // The user's own words: the clip is judged against what they asked, not only against Leo's prompt
  userText: string;
  // The prompt the model was given
  prompt: string;
  requirements: VideoRequirements;
  seconds: number;
  audio: boolean;
  // Started from the user's picture: the first frame is that picture
  fromImage: boolean;
  // The user's picture (data URL), shown to the checker so faces and products can be compared
  referenceImage?: string;
}

const LABELS: Record<string, string> = {
  identity: 'Same person / object as the picture',
  subject: 'Main subject',
  action: 'Subject action',
  scene: 'Setting / scene',
  style: 'Visual style',
  camera: 'Camera movement',
  motion: 'Motion quality',
  artifacts: 'Visual artifacts / realism',
  avoid: 'Excluded elements',
};
// Judged from a few still frames: weak evidence
const FRAME_LIMITED = new Set(['camera', 'motion']);

const GUIDE = `You check an AI-generated video against what the user asked for. You see still frames taken in order, evenly spread over the clip. Reply with JSON only:
{"checks":[{"id":"subject","passed":true,"severity":"critical","issue":"","fix":""}],"score":85}

- One check for each id: subject, action, scene, style, camera, motion, artifacts; plus "must_1", "must_2"… for each required item listed, and "avoid" when things to leave out are listed. Skip an id only when the request says nothing it could be judged on (then leave it out).
- severity "critical" when the user would say the video is wrong: the main subject missing or different, a required item missing, an excluded item visible, the wrong style (cartoon instead of realistic or the reverse), or severe distortion (melted or extra faces, limbs or fingers, objects merging, garbled scene). Otherwise "minor".
- camera and motion: you only see still frames. Fail them only when the frames clearly contradict the request (e.g. all frames identical when movement was asked, the subject jumping between unrelated poses). Never fail them as "critical" on a guess.
- identity: only when a reference picture from the user comes first. Do the people, faces, products, logos and text in the frames match that picture (same face and features, skin tone, clothes when kept, same product and colours)? A different-looking face or a changed product is "critical" when the user asked to keep or use that face, person or product; otherwise "minor".
- Sound cannot be judged from frames: never check or mention it.
- issue: when not passed, what is wrong in a few words. fix: when not passed, one short instruction for the video generator that would correct it, specific and visual (e.g. "The cat is clearly orange with white paws"). Empty when passed.
- Judge only what the request asks for. Reasonable creative choices the user did not rule out are fine.
- score: 0-100, how well the clip delivers the request overall.`;

/**
 * Checks a finished clip against the request: a few frames from ffmpeg go to a vision model, which
 * reports each requirement separately (subject, action, scene, style, camera, motion, artifacts,
 * each must-show item, excluded items) instead of one generic score.
 */
@Injectable()
export class VideoQualityService {
  private readonly logger = new Logger(VideoQualityService.name);
  // Overridable in tests
  framesImpl: typeof extractFrames = extractFrames;
  private readonly config: VideoIntelligenceConfig;

  constructor(
    private readonly client: OpenRouterClient,
    @Inject(ROUTING_CONFIG) private readonly routingConfig: RoutingConfig,
    @Optional() @Inject(VIDEO_INTELLIGENCE_CONFIG) config?: VideoIntelligenceConfig,
  ) {
    this.config = config ?? loadVideoIntelligenceConfig();
  }

  /** Why no check can be made right now, or undefined when it can. */
  unavailable(): string | undefined {
    if (this.config.evalMode === 'off') return 'quality checks are turned off';
    if (!this.client.isConfigured()) return 'OpenRouter is not configured';
    if (this.framesImpl === extractFrames && !ffmpegPath()) return 'ffmpeg is not available';
    return undefined;
  }

  evalModel(): string {
    return this.config.evalModel || mediaPlannerModel(this.routingConfig, process.env.VIDEO_PLANNER_MODEL || process.env.IMAGE_PLANNER_MODEL);
  }

  /** Never throws: a failed check is reported as not evaluated, and the clip is delivered as is. */
  async evaluate(video: Buffer, input: QualityInput): Promise<VideoQualityReport> {
    const startedAt = Date.now();
    const skip = (why: string): VideoQualityReport => ({ evaluated: false, skipped: why, score: 0, passed: true, checks: [], retryable: [], latencyMs: Date.now() - startedAt });
    const why = this.unavailable();
    if (why) return skip(why);
    const model = this.evalModel();
    try {
      const frames = await this.framesImpl(video, input.seconds, this.config.evalFrames, this.config.evalTimeoutMs);
      const res = await this.client.complete({
        requestId: `${input.requestId}:video-eval`,
        model,
        maxTokens: 1200,
        temperature: 0,
        // Without this Claude Haiku 5.5 thinks at "medium" effort and the thinking used up the
        // tokens: the answer came back empty ("Unexpected end of JSON input", 27 Nov 2026)
        reasoningEffort: 'none',
        jsonMode: true,
        timeoutMs: this.config.evalTimeoutMs,
        messages: [
          { role: 'system', content: GUIDE },
          {
            role: 'user',
            content: [
              { type: 'text', text: describeRequest(input, frames.length) },
              // The user's picture first, so faces and products can be compared with the frames
              ...(input.referenceImage ? [{ type: 'image_url' as const, image_url: { url: input.referenceImage } }] : []),
              ...frames.map((url) => ({ type: 'image_url' as const, image_url: { url } })),
            ],
          },
        ],
      });
      // No JSON at all: say what came back and why it stopped (finish "length" = cut short)
      if (!res.content?.includes('{')) throw new Error(`no JSON from ${model} (finish: ${res.finishReason ?? 'unknown'}): "${(res.content ?? '').slice(0, 120)}"`);
      const report = this.read(res.content, input);
      return { ...report, model, costUsd: res.usage.providerCostUsd, latencyMs: Date.now() - startedAt };
    } catch (err) {
      this.logger.warn(`[${input.requestId}] Video quality check failed (${(err as Error).message}); delivering the clip unchecked`);
      return { ...skip(`check failed: ${(err as Error).message}`.slice(0, 200)), model };
    }
  }

  /** The vision model's JSON, cleaned: unknown ids dropped, "passed" decided here, not by the model. */
  read(content: string, input: QualityInput): Omit<VideoQualityReport, 'latencyMs'> {
    const json = JSON.parse(content.slice(content.indexOf('{'), content.lastIndexOf('}') + 1));
    const allowed = new Set([...Object.keys(LABELS), ...input.requirements.mustShow.map((_, i) => `must_${i + 1}`)]);
    if (!input.requirements.avoid.length) allowed.delete('avoid');
    if (!input.referenceImage) allowed.delete('identity');
    const seen = new Set<string>();
    const checks: QualityCheck[] = [];
    for (const c of Array.isArray(json.checks) ? json.checks : []) {
      const id = typeof c?.id === 'string' ? c.id.trim().toLowerCase() : '';
      if (!allowed.has(id) || seen.has(id)) continue;
      seen.add(id);
      const passed = c.passed !== false;
      const mustIndex = /^must_(\d)$/.exec(id)?.[1];
      checks.push({
        id,
        label: mustIndex ? `Must show: ${input.requirements.mustShow[Number(mustIndex) - 1]}` : LABELS[id],
        passed,
        // Camera / motion from still frames are never treated as critical on their own
        severity: c.severity === 'critical' && !(FRAME_LIMITED.has(id) && !this.config.retryOnMotion) ? 'critical' : 'minor',
        ...(!passed && typeof c.issue === 'string' && c.issue.trim() ? { issue: c.issue.trim().slice(0, 200) } : {}),
        ...(!passed && typeof c.fix === 'string' && c.fix.trim() ? { fix: c.fix.trim().slice(0, 200) } : {}),
      });
    }
    if (!checks.length) throw new Error('the vision model returned no checks');
    const raw = Number(json.score);
    const score = Number.isFinite(raw) ? Math.max(0, Math.min(100, Math.round(raw))) : Math.round((100 * checks.filter((c) => c.passed).length) / checks.length);
    const critical = checks.filter((c) => !c.passed && c.severity === 'critical');
    return {
      evaluated: true,
      score,
      passed: !critical.length && score >= this.config.evalMinScore,
      checks,
      retryable: critical,
    };
  }
}

function describeRequest(input: QualityInput, frames: number): string {
  const r = input.requirements;
  const lines = [
    `The user's request (any language): """${input.userText.slice(0, 1500)}"""`,
    `The prompt the video model was given: """${input.prompt.slice(0, 1500)}"""`,
    r.subject && `Main subject: ${r.subject}`,
    r.action && `Action: ${r.action}`,
    r.setting && `Setting: ${r.setting}`,
    r.camera && `Camera: ${r.camera}`,
    `Style: ${r.style}`,
    r.mustShow.length ? `Required items:\n${r.mustShow.map((m, i) => `must_${i + 1}: ${m}`).join('\n')}` : '',
    r.avoid.length ? `Must NOT appear (check "avoid"): ${r.avoid.join('; ')}` : '',
    input.referenceImage
      ? 'The FIRST image is the picture the user gave (the reference: check "identity" against it). The images after it are the video frames.'
      : input.fromImage
        ? 'The clip starts from a picture the user gave: the first frame is that picture.'
        : '',
    `${frames} frames from a ${input.seconds}-second clip${input.referenceImage ? ' follow the reference picture' : ' follow'}, in order.`,
  ];
  return lines.filter(Boolean).join('\n');
}
