import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { loadRoutingConfig } from '../llm/config/routing.config.js';
import { applyVideoModelOverrides, VIDEO_MODEL_LIST, VIDEO_MODELS, videoCostUsd, type VideoModel } from './video-models.js';
import { parseRequirements, requirementsFromText, routeVideo, type VideoRequirements } from './video-router.js';
import { adaptVideoRequest, fallbackVideoPrompt, retryPrompt } from './video-prompt-adapter.js';
import { loadVideoIntelligenceConfig, type VideoIntelligenceConfig } from './video-intelligence.config.js';
import { VideoQualityService, type VideoQualityReport } from './video-quality.service.js';
import { VideoGenerationService, type GeneratedVideo, type VideoPlan } from './video-generation.service.js';
import { VideoIntelligenceService } from './video-intelligence.service.js';
import { isSuccessful } from './video-analytics.service.js';
import { extractFrames } from './video-frames.js';
import { ffmpegPath } from './gif.js';
import { spokenLanguage, wantsNoSound, wantsSound } from './video-intent.js';
import { inUserLanguage } from '../images/image-intent.js';

const req = (over: Partial<VideoRequirements> = {}): VideoRequirements => ({
  subject: 'a cat',
  action: 'plays',
  camera: '',
  setting: '',
  style: 'realistic',
  mustShow: [],
  avoid: [],
  complexity: 'simple',
  priorities: ['realism'],
  ...over,
});
const route = (over: Partial<Parameters<typeof routeVideo>[0]> = {}) =>
  routeVideo({ tier: 'pro', seconds: 5, exactLength: false, audio: false, fromImage: false, aspectRatio: '16:9', requirements: req(), ...over });

describe('pricing and model settings', () => {
  it('Veo is priced without sound unless sound is wanted; unknown = the higher price for budget checks', () => {
    expect(videoCostUsd(VIDEO_MODELS.veoLite, 4, false)).toBeCloseTo(0.12);
    expect(videoCostUsd(VIDEO_MODELS.veoLite, 4, true)).toBeCloseTo(0.2);
    expect(videoCostUsd(VIDEO_MODELS.veoLite, 4)).toBeCloseTo(0.2);
    expect(videoCostUsd(VIDEO_MODELS.grokLite, 5, true)).toBeCloseTo(0.15);
  });

  it('VIDEO_MODEL_OVERRIDES changes prices and ratings, can turn a model off, and ignores bad input', () => {
    const { models, warnings } = applyVideoModelOverrides(
      VIDEO_MODEL_LIST,
      JSON.stringify({ 'x-ai/grok-imagine-video-1.5-lite': { usdPerSecond: 0.02, ratings: { motion: 4, realism: 9 } }, 'alibaba/wan-3.0': { enabled: false }, 'nope/x': {} }),
    );
    const grok = models.find((m) => m.id === VIDEO_MODELS.grokLite.id)!;
    expect(grok.usdPerSecond).toBe(0.02);
    expect(grok.ratings.motion).toBe(4);
    expect(grok.ratings.realism).toBe(5);
    expect(models.some((m) => m.id === VIDEO_MODELS.wan3.id)).toBe(false);
    expect(warnings).toEqual(['VIDEO_MODEL_OVERRIDES: unknown model nope/x']);
    expect(applyVideoModelOverrides(VIDEO_MODEL_LIST, '{oops').warnings[0]).toMatch(/not valid JSON/);
  });

  it('config: retries can never exceed one, and bad numbers fall back to the defaults', () => {
    const c = loadVideoIntelligenceConfig({ VIDEO_MAX_AUTO_RETRIES: '5', VIDEO_EVAL_MODE: 'LOG', VIDEO_EVAL_FRAMES: 'abc' });
    expect(c.maxAutoRetries).toBe(1);
    expect(c.evalMode).toBe('log');
    expect(c.evalFrames).toBe(4);
    expect(loadVideoIntelligenceConfig({}).routing).toBe('smart');
    expect(loadVideoIntelligenceConfig({ VIDEO_ROUTING_MODE: 'planner' }).routing).toBe('planner');
  });
});

describe('routeVideo', () => {
  const stylised = req({ style: 'stylised', priorities: ['adherence'] });

  it('a realistic clip goes to Veo even when simple (28 Nov: Grok looked unreal); a stylised one to the cheapest, Grok', () => {
    expect(route({ tier: 'free' }).ranked[0].id).toBe(VIDEO_MODELS.veoLite.id);
    expect(route({ tier: 'free', requirements: stylised }).ranked[0].id).toBe(VIDEO_MODELS.grokLite.id);
  });

  it('sound: realistic on Veo, stylised on Grok, a cartoon on Wan when the plan can afford it', () => {
    expect(route({ tier: 'free', audio: true }).ranked[0].id).toBe(VIDEO_MODELS.veoLite.id);
    const r = route({ tier: 'free', audio: true, requirements: stylised });
    expect(r.ranked.slice(0, 2).map((m) => m.id)).toEqual([VIDEO_MODELS.grokLite.id, VIDEO_MODELS.veoLite.id]);
    // Wan was listed as silent until Dec 2026, so a cartoon with sound never got the animation model
    const cartoon = req({ style: 'animation', priorities: ['animation'] });
    expect(route({ tier: 'pro', audio: true, requirements: cartoon }).ranked[0].id).toBe(VIDEO_MODELS.wan3.id);
    for (const m of VIDEO_MODEL_LIST) expect(m.audio && m.audioParam, m.id).toBe(true);
  });

  it('10 seconds with sound: a stylised clip gets all 10 s on Grok; a realistic one stays on Veo (8 s at most)', () => {
    const r = route({ tier: 'pro', audio: true, seconds: 10, exactLength: true, requirements: stylised });
    expect(r.ranked[0].id).toBe(VIDEO_MODELS.grokLite.id);
    expect(videoCostUsd(r.ranked[0], 10, true)).toBeCloseTo(0.3);
    expect(route({ tier: 'pro', audio: true, seconds: 10, exactLength: true }).ranked[0].id).toBe(VIDEO_MODELS.veoLite.id);
  });

  it('animation goes to the animation model when the plan can afford it, and to the best fit otherwise', () => {
    const anim = req({ style: 'animation', priorities: ['animation'] });
    expect(route({ requirements: anim }).ranked[0].id).toBe(VIDEO_MODELS.wan3.id);
    const free = route({ tier: 'free', requirements: anim });
    expect(free.ranked.map((m) => m.id)).not.toContain(VIDEO_MODELS.wan3.id);
    expect(free.reason).toMatch(/best available fit/);
  });

  it('a detailed cinematic clip gets a strong model: the cheaper one when the length may vary, the exact length when it was written', () => {
    const detailed = req({ style: 'cinematic', complexity: 'detailed', priorities: ['cinematic'] });
    // Veo when the length may vary, Seedance Mini for a written length
    expect(route({ requirements: detailed }).ranked[0].id).toBe(VIDEO_MODELS.veoLite.id);
    expect(route({ requirements: detailed, exactLength: true }).ranked[0].id).toBe(VIDEO_MODELS.seedanceMini.id);
    // Never the 480p model or the all-rounder for a detailed clip
    expect(route({ requirements: detailed }).ranked.slice(0, 2).map((m) => m.id)).not.toContain(VIDEO_MODELS.seedanceFast.id);
    expect(route({ requirements: detailed }).ranked.slice(0, 2).map((m) => m.id)).not.toContain(VIDEO_MODELS.grokLite.id);
  });

  it('a model whose checked clips keep failing is passed over (with enough samples)', () => {
    const stats = new Map([[VIDEO_MODELS.grokLite.id, { samples: 50, passRate: 0.3 }]]);
    expect(route({ tier: 'free', stats, requirements: stylised }).ranked[0].id).not.toBe(VIDEO_MODELS.grokLite.id);
    const few = new Map([[VIDEO_MODELS.grokLite.id, { samples: 3, passRate: 0 }]]);
    expect(route({ tier: 'free', stats: few, requirements: stylised }).ranked[0].id).toBe(VIDEO_MODELS.grokLite.id);
  });

  it('respects exclusions and a cost cap (used for retries)', () => {
    const r = route({ tier: 'pro', exclude: [VIDEO_MODELS.grokLite.id], maxCostUsd: 0.13 });
    expect(r.ranked.map((m) => m.id)).toEqual([VIDEO_MODELS.veoLite.id]);
  });

  it('requirements: word rules when the planner sends none, cleaned when it does', () => {
    expect(requirementsFromText('anime girl dancing in rain', false).style).toBe('animation');
    expect(requirementsFromText('drone shot over Goa beach', true).priorities[0]).toBe('audio');
    const parsed = parseRequirements({ style: 'cinematic', must_show: ['a red car', 'a red car', 7], avoid: ['people'], priorities: ['cinematic', 'magic'] }, 'x', false);
    expect(parsed).toMatchObject({ style: 'cinematic', mustShow: ['a red car'], avoid: ['people'], priorities: ['cinematic'] });
  });
});

describe('provider-specific requests', () => {
  const avoid = req({ avoid: ['people', 'text'] });

  it('Veo gets a real negative prompt; the prompt itself does not name the excluded things', () => {
    const a = adaptVideoRequest(VIDEO_MODELS.veoLite, 'A quiet beach at dawn.', false, avoid);
    expect(a.prompt).toBe('A quiet beach at dawn.');
    expect(a.optional).toEqual({ generate_audio: false, provider: { options: { 'google-vertex': { parameters: { negativePrompt: 'people, text' } } } } });
    expect(a.promptWithoutOptional).toBe('A quiet beach at dawn. No people, no text.');
  });

  it('models without a negative prompt get the exclusions written in, once', () => {
    expect(adaptVideoRequest(VIDEO_MODELS.grokLite, 'A quiet beach at dawn', false, avoid).prompt).toBe('A quiet beach at dawn. No people, no text.');
    expect(adaptVideoRequest(VIDEO_MODELS.grokLite, 'A quiet beach, no people.', false, avoid).prompt).toBe('A quiet beach, no people. No text.');
  });

  it('generate_audio is sent as false for silent clips to every model that lists it', () => {
    expect(adaptVideoRequest(VIDEO_MODELS.seedanceFast, 'p', false).optional).toEqual({ generate_audio: false });
    expect(adaptVideoRequest(VIDEO_MODELS.veoLite, 'p', true).optional).toEqual({ generate_audio: true });
    expect(adaptVideoRequest(VIDEO_MODELS.wan3, 'p', false).optional).toEqual({ generate_audio: false });
    expect(adaptVideoRequest(VIDEO_MODELS.wan3, 'p', true).optional).toEqual({ generate_audio: true });
  });

  it('nothing is excluded that the user did not ask to leave out (no default "No cgi, no cartoon")', () => {
    for (const m of [VIDEO_MODELS.grokLite, VIDEO_MODELS.veoLite]) {
      expect(adaptVideoRequest(m, 'Boys play cricket in a gully.', true, req())).toEqual({
        prompt: 'Boys play cricket in a gully.',
        promptWithoutOptional: 'Boys play cricket in a gully.',
        optional: { generate_audio: true },
      });
    }
  });

  it('without a planner the prompt is the user\'s own words plus the camera they picked, no scenery', () => {
    expect(fallbackVideoPrompt('make a video of boys playing cricket in a narrow gully', req())).toBe('boys playing cricket in a narrow gully');
    expect(fallbackVideoPrompt('a girl dancing on a terrace', req({ camera: 'orbit' }))).toBe('a girl dancing on a terrace, camera orbiting around the subject');
    expect(fallbackVideoPrompt('make a video', req())).toBe('make a video');
  });

  it('a retry restates only what was missed, in front of the same prompt', () => {
    expect(retryPrompt('A cat on a sofa.', ['The cat is clearly orange.', ''])).toBe('The cat is clearly orange. A cat on a sofa.');
    expect(retryPrompt('Same.', [])).toBe('Same.');
  });

  it('when the API rejects an optional field (400, not billed) the job is sent once more without it', async () => {
    const bodies: any[] = [];
    const svc = new VideoGenerationService({ isConfigured: () => false } as any, { apiKey: 'k', baseUrl: 'https://or.test/api/v1', appName: 'Ask Leo' }, loadRoutingConfig({}));
    svc.pollIntervalMs = 1;
    const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { 'Content-Type': 'application/json' } });
    svc.fetchImpl = (async (url: string, init?: RequestInit) => {
      if (url.endsWith('/videos')) {
        bodies.push(JSON.parse(String(init?.body)));
        return bodies.length === 1 ? json({ error: { message: 'Unsupported parameter: provider' } }, 400) : json({ id: 'j' }, 202);
      }
      if (url.endsWith('/videos/j')) return json({ status: 'completed', usage: { cost: 0.12 } });
      return new Response(new Uint8Array([1]), { headers: { 'Content-Type': 'video/mp4' } });
    }) as any;
    const plan: VideoPlan = { aspectRatio: '16:9', seconds: 4, audio: false, prompt: 'A beach.', reply: 'ok', blocked: false, method: 'llm', requirements: avoid, route: [VIDEO_MODELS.veoLite.id] };
    const video = await svc.generate(plan, 'pro');
    expect(video.model.id).toBe(VIDEO_MODELS.veoLite.id);
    expect(bodies[0].provider).toBeDefined();
    expect(bodies[1].provider).toBeUndefined();
    expect(bodies[1].generate_audio).toBeUndefined();
    expect(bodies[1].prompt).toBe('A beach. No people, no text.');
  });
});

describe('VideoQualityService', () => {
  const config = (over: Partial<VideoIntelligenceConfig> = {}) => ({ ...loadVideoIntelligenceConfig({}), ...over });
  const input = { requestId: 'r', userText: 'a red car on a beach, no people', prompt: 'p', requirements: req({ mustShow: ['a red car'], avoid: ['people'] }), seconds: 5, audio: false, fromImage: false };
  const make = (answer: object | Error, over: Partial<VideoIntelligenceConfig> = {}) => {
    const complete = vi.fn(async () => {
      if (answer instanceof Error) throw answer;
      return { content: JSON.stringify(answer), usage: { providerCostUsd: 0.002 } };
    });
    const svc = new VideoQualityService({ isConfigured: () => true, complete } as any, loadRoutingConfig({}), config(over));
    svc.framesImpl = vi.fn(async () => ['data:image/jpeg;base64,AA', 'data:image/jpeg;base64,BB']);
    return { svc, complete };
  };

  it('reports each requirement separately and decides "passed" itself', async () => {
    const { svc, complete } = make({
      score: 70,
      checks: [
        { id: 'subject', passed: true, severity: 'critical' },
        { id: 'must_1', passed: false, severity: 'critical', issue: 'car is blue', fix: 'The car is bright red' },
        { id: 'avoid', passed: true },
        { id: 'invented', passed: false, severity: 'critical' },
      ],
    });
    const q = await svc.evaluate(Buffer.from('v'), input);
    expect(q).toMatchObject({ evaluated: true, passed: false, score: 70, costUsd: 0.002 });
    expect(q.checks.map((c) => c.id)).toEqual(['subject', 'must_1', 'avoid']);
    expect(q.retryable).toEqual([expect.objectContaining({ id: 'must_1', label: 'Must show: a red car', fix: 'The car is bright red' })]);
    const content = (complete.mock.calls[0] as any)[0].messages[1].content;
    expect(content.filter((p: any) => p.type === 'image_url')).toHaveLength(2);
    expect(content[0].text).toContain('must_1: a red car');
  });

  it('camera and motion from still frames never cause a retry on their own', async () => {
    const { svc } = make({ score: 80, checks: [{ id: 'camera', passed: false, severity: 'critical', issue: 'static' }] });
    const q = await svc.evaluate(Buffer.from('v'), input);
    expect(q.retryable).toEqual([]);
    expect(q.passed).toBe(true);
  });

  it('a failed check never blocks the clip: it is reported as not evaluated', async () => {
    const q = await make(new Error('timeout')).svc.evaluate(Buffer.from('v'), input);
    expect(q).toMatchObject({ evaluated: false, passed: true, retryable: [] });
    expect(q.skipped).toMatch(/timeout/);
    expect((await make({}, { evalMode: 'off' }).svc.evaluate(Buffer.from('v'), input)).skipped).toMatch(/turned off/);
  });
});

describe('VideoIntelligenceService (check + one cost-limited retry)', () => {
  const clip = (model: VideoModel = VIDEO_MODELS.grokLite, costUsd = 0.15): GeneratedVideo => ({ data: Buffer.from(model.id), mediaType: 'video/mp4', model, seconds: 5, costUsd, latencyMs: 10, fallbackCount: 0 });
  const report = (over: Partial<VideoQualityReport> = {}): VideoQualityReport => ({ evaluated: true, score: 90, passed: true, checks: [], retryable: [], latencyMs: 1, ...over });
  const miss = (id: string, fix = 'The car is bright red') => report({ score: 40, passed: false, retryable: [{ id, label: id, passed: false, severity: 'critical', issue: 'wrong', fix }] });
  const basePlan: VideoPlan = { aspectRatio: '16:9', seconds: 5, audio: false, prompt: 'A red car on a beach.', reply: 'ok', blocked: false, method: 'llm', requirements: req(), routingMode: 'smart' };

  const make = (reports: VideoQualityReport[], over: Partial<VideoIntelligenceConfig> = {}) => {
    // These tests are about the retry, which is off by default: turned on here
    const config = { ...loadVideoIntelligenceConfig({ VIDEO_MAX_AUTO_RETRIES: '1' }), ...over };
    const videos = new VideoGenerationService({ isConfigured: () => false } as any, { apiKey: 'k', baseUrl: 'x', appName: 'a' }, loadRoutingConfig({}), config);
    const generate = vi.spyOn(videos, 'generate');
    const quality = { unavailable: () => undefined, evaluate: vi.fn(async () => reports.shift() ?? report()) };
    const analytics = { record: vi.fn() };
    const svc = new VideoIntelligenceService(videos, quality as any, analytics as any, config);
    return { svc, generate, quality, analytics };
  };
  const run = (svc: VideoIntelligenceService, tier: 'free' | 'pro' = 'free', plan = basePlan) => svc.generate({ plan, tier, userText: 'red car', requestId: 'r', messageId: 'm1' });

  it('by default there is no automatic retry: one paid clip, checked after delivery for the analytics', async () => {
    const { svc, generate, quality } = make([miss('must_1')], { maxAutoRetries: loadVideoIntelligenceConfig({}).maxAutoRetries });
    expect(loadVideoIntelligenceConfig({}).maxAutoRetries).toBe(0);
    generate.mockResolvedValueOnce(clip());
    const v = await run(svc);
    expect(generate).toHaveBeenCalledTimes(1);
    expect(v.retryCount).toBe(0);
    await new Promise((r) => setTimeout(r, 0));
    expect(quality.evaluate).toHaveBeenCalledOnce();
  });

  it('a clip that passes is delivered as is: one paid clip, one check', async () => {
    const { svc, generate, analytics } = make([report()]);
    generate.mockResolvedValueOnce(clip());
    const v = await run(svc);
    expect(v.retryCount).toBe(0);
    expect(generate).toHaveBeenCalledTimes(1);
    expect(analytics.record).toHaveBeenCalledWith(expect.objectContaining({ attempt: 0, delivered: true, messageId: 'm1', status: 'success' }));
  });

  it('a missing required item: one retry on the same model with the fix restated, and the better clip delivered', async () => {
    const { svc, generate, analytics } = make([miss('must_1'), report({ score: 85 })]);
    generate.mockResolvedValueOnce(clip()).mockResolvedValueOnce(clip(VIDEO_MODELS.grokLite, 0.15));
    const onRetry = vi.fn();
    const v = await svc.generate({ plan: basePlan, tier: 'free', userText: 'red car', requestId: 'r', onRetry });
    expect(generate).toHaveBeenCalledTimes(2);
    const retryPlan = generate.mock.calls[1][0];
    expect(retryPlan.modelId).toBe(VIDEO_MODELS.grokLite.id);
    expect(retryPlan.route).toEqual([VIDEO_MODELS.grokLite.id]);
    expect(retryPlan.prompt).toBe('The car is bright red. A red car on a beach.');
    expect(onRetry).toHaveBeenCalledOnce();
    expect(v).toMatchObject({ retryCount: 1, totalCostUsd: 0.3, prompt: retryPlan.prompt });
    expect(analytics.record.mock.calls.map(([a]) => [a.attempt, a.delivered])).toEqual([[0, false], [1, true]]);
  });

  it('a model weakness (artifacts) switches to a better-rated model when the money left allows', async () => {
    const { svc, generate } = make([miss('artifacts', 'Natural hands'), report()]);
    generate.mockResolvedValueOnce(clip()).mockResolvedValueOnce(clip(VIDEO_MODELS.veoLite, 0.12));
    await run(svc, 'pro');
    expect(generate.mock.calls[1][0].modelId).toBe(VIDEO_MODELS.veoLite.id);
  });

  it('no retry when the cost limit would be passed, and the check then never delays the clip', async () => {
    const { svc, generate, quality } = make([miss('must_1')], { maxRequestCostUsd: { guest: 0, free: 0.2, pro: 1 } });
    generate.mockResolvedValueOnce(clip());
    const v = await run(svc);
    expect(generate).toHaveBeenCalledTimes(1);
    expect(v.retryCount).toBe(0);
    // Checked in the background for the analytics only
    await new Promise((r) => setTimeout(r, 0));
    expect(quality.evaluate).toHaveBeenCalledOnce();
  });

  it('never more than one retry, even when the retry misses too; the first clip stays if the retry is worse', async () => {
    const { svc, generate } = make([miss('must_1'), report({ score: 10, passed: false, retryable: [miss('must_1').retryable[0], miss('subject').retryable[0]] })]);
    generate.mockResolvedValueOnce(clip()).mockResolvedValueOnce(clip());
    const v = await run(svc);
    expect(generate).toHaveBeenCalledTimes(2);
    expect(v.prompt).toBe(basePlan.prompt);
  });

  it('a failed retry delivers the first clip; evaluation off = the old flow', async () => {
    const a = make([miss('must_1')]);
    a.generate.mockResolvedValueOnce(clip()).mockRejectedValueOnce(new Error('overloaded'));
    expect((await run(a.svc)).data.toString()).toBe(VIDEO_MODELS.grokLite.id);
    const off = make([], { evalMode: 'off' });
    off.generate.mockResolvedValueOnce(clip());
    await run(off.svc);
    expect(off.quality.evaluate).not.toHaveBeenCalled();
  });
});

describe('sound by default (27 Nov 2026 test: a clip came back silent)', () => {
  it.each(['without voice', 'make it without sound', 'silent video of rain', 'bina awaaz ke video banao', 'awaaz nahi chahiye', 'mute video', 'बिना आवाज़ के वीडियो'])(
    'no sound: %s',
    (t) => {
      expect(wantsNoSound(t)).toBe(true);
      expect(wantsSound(t)).toBe(false);
    },
  );
  it.each(['ek billi ka video banao', 'a man saying hello', 'video with music', 'no music, just the ocean'])('sound stays on: %s', (t) => expect(wantsNoSound(t)).toBe(false));

  const settings = { apiKey: 'k', baseUrl: 'https://or.test/api/v1', appName: 'Ask Leo' };
  const planner = (answers: (object | string | Error)[]) => {
    const complete = vi.fn(async () => {
      const a = answers.shift();
      if (a instanceof Error) throw a;
      return { content: typeof a === 'string' ? a : JSON.stringify(a ?? {}) };
    });
    return { svc: new VideoGenerationService({ isConfigured: () => true, complete } as any, settings, loadRoutingConfig({})), complete };
  };

  it('a clip has sound unless the user asks for none, even when the planner is down; a GIF never does', async () => {
    const down = planner([new Error('x'), new Error('y')]);
    expect((await down.svc.plan('ek billi sofa par khel rahi hai uska video banao', false, 'r', 'free')).audio).toBe(true);
    expect((await planner([new Error('x'), new Error('y')]).svc.plan('billi ka video bina awaaz ke', false, 'r', 'free')).audio).toBe(false);
    expect((await planner([{ prompt: 'p', reply: 'ok', audio: false }]).svc.plan('a cat video, mute please', false, 'r', 'free')).audio).toBe(false);
    expect((await planner([{ prompt: 'p', reply: 'ok' }]).svc.plan('cat video', false, 'r', 'free')).audio).toBe(true);
    expect((await planner([{ prompt: 'p', reply: 'ok' }]).svc.plan('cat gif', false, 'r', 'free', { gif: true })).audio).toBe(false);
  });

  it('a planner that answers in prose (e.g. a refusal) gets the backup model, and the reason is kept', async () => {
    const { svc, complete } = planner(["I can't help with using a real person's face.", { prompt: 'An actor on a film set.', reply: 'Ye raha aapka video!' }]);
    const plan = await svc.plan('film set par acting karta hua video', false, 'r', 'pro');
    expect(plan.method).toBe('llm');
    expect(plan.prompt).toBe('An actor on a film set.');
    expect((complete.mock.calls[1] as any)[0].model).toBe(loadRoutingConfig({}).classifier.llmModel);
    const failed = await planner(['nope', 'still nope']).svc.plan('film set par acting karta hua video', false, 'r', 'pro');
    expect(failed.method).toBe('rules');
    expect(failed.plannerError).toMatch(/did not answer with JSON \(finish: unknown\): "nope"/);
  });

  it('asked again without the picture, the planner is told it cannot see it (instead of "look at the picture")', async () => {
    const { svc, complete } = planner([new Error('image too large'), { prompt: 'The person in the picture acts on a film set.', reply: 'Ye raha!' }]);
    const plan = await svc.plan('is photo se film set par acting karte hue video', true, 'r', 'pro', {}, undefined, 'data:image/png;base64,AAA');
    expect(plan.method).toBe('llm');
    const [withPic, words] = complete.mock.calls.map((c: any) => c[0]);
    expect(withPic.messages[0].content).toContain('look at it carefully');
    expect(withPic.maxTokens).toBe(1500);
    expect(words.messages[0].content).toContain('you cannot see it this time');
    expect(words.messages[0].content).not.toContain('look at it carefully');
  });

  it('the planner is told: any language or spelling, rich prompts, a user photo of a person is fine, always JSON', async () => {
    const { svc, complete } = planner([{ prompt: 'p', reply: 'ok' }]);
    await svc.plan('ek video banao billi ka', false, 'r', 'pro');
    const system = (complete.mock.calls[0] as any)[0].messages[0].content as string;
    // Dec 2026: clips showed things nobody asked for. Short prompts, only what the user wrote
    expect(system).toContain('40 to 60 words');
    expect(system).toContain('Write ONLY what the user asked for');
    expect(system).toContain('Never invent a story, a twist');
    expect(system).not.toMatch(/small turn of events|CLIMAX|He's right behind you|lively/);
    // Still not stiff figures standing and talking (27 Nov 2026 feedback on the forest gossip clip)
    expect(system).toContain('not stiff figures');
    expect(system).toContain('Hindi, Hinglish, broken English, typos');
    expect(system).toContain('is NOT deceptive');
    expect(system).toContain('Never answer in sentences');
  });

  it('with a photo, Seedance (refuses real people in pictures) is not the first choice', () => {
    const detailed = req({ style: 'cinematic', complexity: 'detailed', priorities: ['cinematic'] });
    const noGrok = [VIDEO_MODELS.grokLite.id];
    const r = route({ requirements: detailed, exactLength: true, seconds: 10, fromImage: true, exclude: noGrok });
    expect(r.ranked[0].id).not.toMatch(/seedance/);
    expect(route({ requirements: detailed, exactLength: true, exclude: noGrok }).ranked[0].id).toBe(VIDEO_MODELS.seedanceMini.id);
  });

  it('the quality check sees the user picture first and can fail "identity" (a different face)', async () => {
    const complete = vi.fn(async () => ({ content: JSON.stringify({ score: 50, checks: [{ id: 'identity', passed: false, severity: 'critical', issue: 'different face', fix: 'Keep the exact face from the picture' }] }), usage: {} }));
    const svc = new VideoQualityService({ isConfigured: () => true, complete } as any, loadRoutingConfig({}), loadVideoIntelligenceConfig({}));
    svc.framesImpl = vi.fn(async () => ['data:image/jpeg;base64,F1']);
    const q = await svc.evaluate(Buffer.from('v'), { requestId: 'r', userText: 'use this face', prompt: 'p', requirements: req(), seconds: 8, audio: true, fromImage: true, referenceImage: 'data:image/png;base64,REF' });
    expect(q.retryable.map((c) => c.id)).toEqual(['identity']);
    const parts = (complete.mock.calls[0] as any)[0].messages[1].content;
    expect(parts[1].image_url.url).toBe('data:image/png;base64,REF');
    expect(parts[0].text).toMatch(/FIRST image is the picture the user gave/);
  });
});

describe('27 Nov 2026 forest test: English request, Hindi dialogue, unclear speakers, empty check', () => {
  const FOREST = 'create a video 10 sec in the forest all the animals are talking each other and backbiting to lion kind';
  const settings = { apiKey: 'k', baseUrl: 'https://or.test/api/v1', appName: 'Ask Leo' };

  it('the spoken language is the one asked for, else the one written in', () => {
    expect(spokenLanguage(FOREST)).toBe('English');
    expect(spokenLanguage('jungle mein jaanwar baat kar rahe hai video banao')).toBe('Hindi');
    expect(spokenLanguage('ek video banao, English mein bolna chahiye')).toBe('English');
    expect(spokenLanguage('make a video of a teacher speaking in Tamil')).toBe('Tamil');
    expect(spokenLanguage('बिल्ली का वीडियो बनाओ')).toBe('Hindi');
  });

  it('an English request never gets a Hinglish reply; a Hinglish one never an English one', () => {
    expect(inUserLanguage(FOREST, 'Ye raha aapka jungle video, jaanwar sher ke baare mein baatein', "Here's your video!")).toBe("Here's your video!");
    expect(inUserLanguage(FOREST, "Here's your forest video!", 'x')).toBe("Here's your forest video!");
    expect(inUserLanguage('cat ka video banao', 'Ye raha aapka video!', 'x')).toBe('Ye raha aapka video!');
    expect(inUserLanguage('cat ka video banao', "Here's your video!", 'Ye raha!')).toBe('Ye raha!');
  });

  it('the planner gets the spoken language and the dialogue rules, with thinking turned off', async () => {
    const complete = vi.fn(async () => ({ content: JSON.stringify({ prompt: 'p', reply: "Here's your video!" }) }));
    const svc = new VideoGenerationService({ isConfigured: () => true, complete } as any, settings, loadRoutingConfig({}));
    await svc.plan(FOREST, false, 'r', 'pro');
    const call = (complete.mock.calls[0] as any)[0];
    expect(call.reasoningEffort).toBe('none');
    expect(call.messages[0].content).toContain('Spoken language for this clip: English');
    expect(call.messages[0].content).toContain('NO narrator unless the user asks for one');
    expect(call.messages[0].content).toContain('one at a time');
    // A silent clip gets no speech rules
    complete.mockClear();
    await svc.plan('forest at dawn, without sound', false, 'r', 'pro');
    expect((complete.mock.calls[0] as any)[0].messages[0].content).not.toContain('Spoken language');
  });

  it('the quality check runs with thinking off, and an empty answer says why', async () => {
    const complete = vi.fn(async () => ({ content: '', finishReason: 'length', usage: {} }));
    const svc = new VideoQualityService({ isConfigured: () => true, complete } as any, loadRoutingConfig({}), loadVideoIntelligenceConfig({}));
    svc.framesImpl = vi.fn(async () => ['data:image/jpeg;base64,F1']);
    const q = await svc.evaluate(Buffer.from('v'), { requestId: 'r', userText: FOREST, prompt: 'p', requirements: req(), seconds: 8, audio: true, fromImage: false });
    expect((complete.mock.calls[0] as any)[0].reasoningEffort).toBe('none');
    expect(q.evaluated).toBe(false);
    expect(q.skipped).toMatch(/finish: length/);
  });
});

describe('analytics', () => {
  it('a delivered clip succeeds unless thumbs down or (without thumbs up) a failed check', () => {
    const r = { delivered: true, status: 'success', qualityPassed: false as boolean | null };
    expect(isSuccessful(r)).toBe(false);
    expect(isSuccessful(r, 'up')).toBe(true);
    expect(isSuccessful({ ...r, qualityPassed: null })).toBe(true);
    expect(isSuccessful({ ...r, qualityPassed: true }, 'down')).toBe(false);
    expect(isSuccessful({ ...r, delivered: false, qualityPassed: true })).toBe(false);
  });
});

// Real ffmpeg on a real clip, when both are on this machine
const SAMPLE = '../test-videos/x-ai_grok-imagine-video-1.5-lite.mp4';
describe.skipIf(!ffmpegPath() || !existsSync(SAMPLE))('extractFrames (ffmpeg)', () => {
  it('takes evenly spread small JPEG frames from a clip', async () => {
    const frames = await extractFrames(readFileSync(SAMPLE), 5, 4);
    expect(frames).toHaveLength(4);
    for (const f of frames) expect(f).toMatch(/^data:image\/jpeg;base64,/);
    expect(new Set(frames).size).toBe(4);
  }, 30_000);
});
