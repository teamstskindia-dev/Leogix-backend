// The kind of clip (video prompt types, pgvector) ranks the video models: the router and the planner.
// The planner LLM and pgvector are mocked: no OpenRouter call, no database.
import { describe, expect, it, vi } from 'vitest';
import { loadRoutingConfig } from '../llm/config/routing.config.js';
import { VideoGenerationService } from './video-generation.service.js';
import { VIDEO_MODELS } from './video-models.js';
import { routeVideo, type VideoRequirements } from './video-router.js';
import type { VideoPromptTypeMatch } from './prompt-types/video-prompt-type.service.js';

const VEO = VIDEO_MODELS.veoLite.id;
const MINI = VIDEO_MODELS.seedanceMini.id;
const settings = { apiKey: 'k', baseUrl: 'https://or.test/api/v1', appName: 'Ask Leo' };

const AD: VideoRequirements = {
  subject: 'a perfume bottle',
  action: 'rotates',
  camera: 'slow orbit',
  setting: 'black studio',
  style: 'cinematic',
  mustShow: [],
  avoid: [],
  complexity: 'detailed',
  priorities: ['cinematic', 'detail'],
};
const route = (over: Partial<Parameters<typeof routeVideo>[0]> = {}) =>
  routeVideo({ tier: 'pro', seconds: 5, exactLength: false, audio: false, fromImage: false, aspectRatio: '16:9', requirements: AD, ...over });

describe('routeVideo with type scores', () => {
  it('without scores, a cinematic clip goes to the most realistic suitable model (as before)', () => {
    expect(route().ranked[0].id).toBe(VEO);
  });

  it('with scores, the best model for this kind of clip goes first among the suitable ones', () => {
    const decision = route({ typeScores: { [MINI]: 9.2, [VEO]: 8.4 }, typeName: 'Product ad 0.42' });
    expect(decision.ranked[0].id).toBe(MINI);
    expect(decision.reason).toContain('[type: Product ad 0.42, score 9.2]');
  });

  it('scores closer than 0.25 count as equal: the other rules decide', () => {
    expect(route({ typeScores: { [MINI]: 8.6, [VEO]: 8.5 } }).ranked[0].id).toBe(VEO);
  });

  it('never beats what the clip needs: sound wanted keeps the model that does sound well first', () => {
    // Seedance's sound is rated 3, below the 4 a clip with sound needs
    expect(route({ audio: true, typeScores: { [MINI]: 9.9, [VEO]: 5 } }).ranked[0].id).toBe(VEO);
  });

  it('never beats the budget', () => {
    // Free: $0.20 a clip; Seedance Mini costs $0.38 for 5 seconds
    const ranked = route({ tier: 'free', typeScores: { [MINI]: 9.9 } }).ranked;
    expect(ranked.map((m) => m.id)).not.toContain(MINI);
  });
});

describe('VideoGenerationService.plan with video prompt types', () => {
  const MATCH: VideoPromptTypeMatch = {
    types: [{ id: 15, family: 'Ads & Products', name: 'Product ad', style: 'cinematic', similarity: 0.42 }],
    models: [
      { modelId: MINI, score: 9.2 },
      { modelId: VEO, score: 8.4 },
    ],
  };
  const ANSWER = {
    aspect_ratio: '16:9',
    seconds: 5,
    audio: false,
    prompt: 'A perfume bottle rotating slowly on a black background, studio light.',
    reply: 'Ye raha aapka ad!',
    requirements: { subject: 'a perfume bottle', action: 'rotates', camera: 'orbit', setting: 'studio', style: 'cinematic', complexity: 'detailed', priorities: ['cinematic', 'detail'] },
  };
  const make = (match: VideoPromptTypeMatch | null | Error) => {
    const complete = vi.fn(async () => ({ content: JSON.stringify(ANSWER) }));
    const promptTypes = {
      match: vi.fn(async () => {
        if (match instanceof Error) throw match;
        return match;
      }),
    };
    const svc = new VideoGenerationService({ isConfigured: () => true, complete } as any, settings, loadRoutingConfig({}), undefined, undefined, promptTypes as any);
    return { svc, complete, promptTypes };
  };

  it('matches the request, tells the planner the kind, and routes to the best-scoring model', async () => {
    const { svc, complete, promptTypes } = make(MATCH);
    const plan = await svc.plan('mere perfume ka ad bana do, bina awaaz ke', false, 'r1', 'pro');
    expect(promptTypes.match).toHaveBeenCalledWith('mere perfume ka ad bana do, bina awaaz ke', { fromImage: false }, 'r1');
    expect((complete.mock.calls[0] as any)[0].messages[0].content).toContain('"Ads & Products: Product ad"');
    expect(plan.promptType?.name).toBe('Product ad');
    expect(plan.typeScores).toEqual({ [MINI]: 9.2, [VEO]: 8.4 });
    expect(plan.modelId).toBe(MINI);
    expect(plan.routeReason).toContain('Product ad');
  });

  it('a clip from the user’s photo asks for "Animate a photo"', async () => {
    const { svc, promptTypes } = make(MATCH);
    await svc.plan('isko animate karo', true, 'r2', 'pro');
    expect(promptTypes.match).toHaveBeenCalledWith('isko animate karo', { fromImage: true }, 'r2');
  });

  it('no match or a failure: routed by the requirements alone, as before', async () => {
    for (const match of [null, new Error('db down')]) {
      const { svc, complete } = make(match);
      const plan = await svc.plan('mere perfume ka ad bana do, bina awaaz ke', false, 'r3', 'pro');
      expect(plan.promptType).toBeUndefined();
      expect((complete.mock.calls[0] as any)[0].messages[0].content).not.toContain("Leo's catalog reads this request");
      expect(plan.modelId).toBe(VEO);
    }
  });

  it('the planner failing still uses the scores (word-rules plan)', async () => {
    const { svc, complete } = make(MATCH);
    complete.mockRejectedValue(new Error('outage'));
    const plan = await svc.plan('a cinematic perfume commercial with a slow orbit, detailed, bina awaaz ke', false, 'r4', 'pro');
    expect(plan.method).toBe('rules');
    expect(plan.typeScores?.[MINI]).toBe(9.2);
  });
});
