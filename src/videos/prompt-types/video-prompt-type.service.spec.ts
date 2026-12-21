// The embedding model, OpenRouter's model list and the database are mocked: these tests never
// call OpenRouter or Postgres (and never a paid model)
import { describe, expect, it, vi } from 'vitest';
import { loadRoutingConfig } from '../../llm/config/routing.config.js';
import { loadOpenRouterSettings } from '../../llm/openrouter.settings.js';
import { EMBEDDING_DIMENSIONS } from '../../llm/prompt-types/prompt-type.service.js';
import { VIDEO_EDIT_MODEL, VIDEO_MODEL_LIST, VIDEO_MODELS } from '../video-models.js';
import { ANIMATE_PHOTO_TYPE_ID, VIDEO_PROMPT_TYPES } from './video-prompt-type-catalog.js';
import { combineVideoPromptTypes, videoDataHashOf, VideoPromptTypeService, videoTextHashOf } from './video-prompt-type.service.js';

const vec = (fill = 0.01) => Array.from({ length: EMBEDDING_DIMENSIONS }, () => fill);
const scores = (...pairs: [string, number][]) => pairs.map(([modelId, score]) => ({ modelId, score }));
const VEO = VIDEO_MODELS.veoLite.id;
const WAN = VIDEO_MODELS.wan3.id;
const MINI = VIDEO_MODELS.seedanceMini.id;

const PRODUCT = { id: 15, family: 'Ads & Products', name: 'Product ad', style: 'cinematic', similarity: 0.42, models: scores([MINI, 9.2], [VEO, 8.4]) };
const FOOD = { id: 16, family: 'Ads & Products', name: 'Food & restaurant promo', style: 'cinematic', similarity: 0.4, models: scores([MINI, 9.4], [VEO, 8.3]) };
const ANIME = { id: 31, family: 'Animation', name: 'Anime', style: 'animation', similarity: 0.21, models: scores([WAN, 8.5], [VEO, 7.3]) };
const PHOTO = { id: ANIMATE_PHOTO_TYPE_ID, family: 'From a photo', name: 'Animate a photo', style: 'realistic', similarity: 0.1, models: scores([VEO, 9.5], [MINI, 7.8]) };

describe('combineVideoPromptTypes', () => {
  const opts = { minSimilarity: 0.2, topTypes: 3, margin: 0.05, temperature: 0.02 };

  it('ranks models by the closest types’ scores, the closest type counting most', () => {
    const match = combineVideoPromptTypes([PRODUCT, FOOD, ANIME], [], opts)!;
    expect(match.types.map((t) => t.id)).toEqual([15, 16]);
    expect(match.types[0]).toMatchObject({ name: 'Product ad', style: 'cinematic' });
    expect(match.models.map((m) => m.modelId)).toEqual([MINI, VEO]);
    expect(match.models[0].score).toBeGreaterThan(9.2);
    expect(match.models[0].score).toBeLessThan(9.4);
  });

  it('a clip from the user’s photo always counts "Animate a photo"', () => {
    const match = combineVideoPromptTypes([PRODUCT, PHOTO], [ANIMATE_PHOTO_TYPE_ID], opts)!;
    expect(match.types.map((t) => t.id)).toContain(ANIMATE_PHOTO_TYPE_ID);
  });

  it('returns null when no type is close enough', () => {
    expect(combineVideoPromptTypes([{ ...ANIME, similarity: 0.1 }], [], opts)).toBeNull();
    expect(combineVideoPromptTypes([], [], opts)).toBeNull();
  });
});

function makeService(env: Record<string, string> = {}, listedIds?: string[]) {
  const config = loadRoutingConfig({ ROUTER_ENGINE: 'leo', ...env });
  const client = { isConfigured: () => true, embed: vi.fn(async ({ input }: { input: string[] }) => input.map(() => vec())) };
  const prisma = {
    $queryRaw: vi.fn(),
    $executeRaw: vi.fn(async () => 1),
    $transaction: vi.fn(async (ops: unknown[]) => ops),
    videoModelInfo: { findMany: vi.fn(async () => []), upsert: vi.fn((x: unknown) => x) },
    videoPromptType: { upsert: vi.fn((x: unknown) => x), deleteMany: vi.fn(async () => ({ count: 0 })) },
    videoPromptTypeModel: { upsert: vi.fn((x: unknown) => x), deleteMany: vi.fn((x: unknown) => x) },
  };
  const service = new VideoPromptTypeService(prisma as any, client as any, loadOpenRouterSettings({ OPENROUTER_API_KEY: 'k' }), config);
  // OpenRouter lists every model except Wan 3.0 (unless told otherwise)
  const listed = (listedIds ?? [...VIDEO_MODEL_LIST.map((m) => m.id), VIDEO_EDIT_MODEL.id].filter((id) => id !== WAN)).map((id) => ({ id }));
  service.fetchImpl = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ data: listed }) })) as any;
  return { service, client, prisma, config };
}

describe('VideoPromptTypeService.sync', () => {
  it('stores every video model once, the edit model as edit-only, and marks the ones OpenRouter no longer lists', async () => {
    const { service, prisma } = makeService();
    prisma.$queryRaw.mockResolvedValue([]);
    const result = await service.sync();
    const upserts = prisma.videoModelInfo.upsert.mock.calls.map((c: any) => c[0]);
    const all = Object.values(VIDEO_MODELS).length + 1;
    expect(upserts).toHaveLength(all);
    expect(new Set(upserts.map((u: any) => u.where.id)).size).toBe(all);
    const row = (id: string) => upserts.find((u: any) => u.where.id === id).create;
    expect(row(WAN).available).toBe(false);
    expect(row(VEO)).toMatchObject({ available: true, editOnly: false, provider: 'google', audio: true, durations: [4, 6, 8] });
    expect(row(VEO).ratings).toMatchObject({ realism: 5 });
    expect(row(VIDEO_EDIT_MODEL.id)).toMatchObject({ available: true, editOnly: true });
    expect(result.unavailable).toEqual([WAN]);
    expect(result.written).toBe(VIDEO_PROMPT_TYPES.length);
  });

  it('writes each type with every model ranked by score, and embeds the types in one call', async () => {
    const { service, prisma, client } = makeService();
    prisma.$queryRaw.mockResolvedValue([]);
    await service.sync();
    const anime = prisma.videoPromptTypeModel.upsert.mock.calls.map((c: any) => c[0]).filter((u: any) => u.where.promptTypeId_modelId.promptTypeId === 31);
    expect(anime).toHaveLength(VIDEO_MODEL_LIST.length);
    expect(anime[0].create).toMatchObject({ modelId: WAN, rank: 1 });
    expect(anime[0].create.score).toBeGreaterThan(anime[1].create.score);
    const typeRow = prisma.videoPromptType.upsert.mock.calls.map((c: any) => c[0]).find((u: any) => u.where.id === 31);
    expect(typeRow.create).toMatchObject({ family: 'Animation', name: 'Anime', style: 'animation', needs: { animation: 5, motion: 2, adherence: 1 } });
    expect(client.embed).toHaveBeenCalledTimes(1);
    expect(client.embed.mock.calls[0][0].input).toHaveLength(VIDEO_PROMPT_TYPES.length);
  });

  it('skips unchanged types and keeps the last known availability when the list can’t be fetched', async () => {
    const { service, prisma, client, config } = makeService();
    prisma.$queryRaw.mockResolvedValue(
      VIDEO_PROMPT_TYPES.map((t) => ({ id: t.id, textHash: videoTextHashOf(t), dataHash: videoDataHashOf(t), embeddingModel: config.promptTypes.embeddingModel, hasEmbedding: true })),
    );
    service.fetchImpl = vi.fn(async () => {
      throw new Error('offline');
    }) as any;
    const result = await service.sync();
    expect(result).toMatchObject({ written: 0, embedded: 0, unavailable: [] });
    expect(client.embed).not.toHaveBeenCalled();
  });

  it('a changed rating rewrites the types (the scores are part of the stored data)', () => {
    const t = VIDEO_PROMPT_TYPES[0];
    const changed = VIDEO_MODEL_LIST.map((m) => (m.id === VEO ? { ...m, ratings: { ...m.ratings, realism: 1 } } : m));
    expect(videoDataHashOf(t, changed)).not.toBe(videoDataHashOf(t));
  });

  it('a model turned off is stored as unavailable and left out of the types', async () => {
    const { service, prisma } = makeService({}, [...VIDEO_MODEL_LIST.map((m) => m.id), VIDEO_EDIT_MODEL.id]);
    prisma.$queryRaw.mockResolvedValue([]);
    const inUse = VIDEO_MODEL_LIST.filter((m) => m.id !== MINI);
    const known = [
      ...Object.values(VIDEO_MODELS).map((model) => ({ model, editOnly: false, enabled: model.id !== MINI })),
      { model: VIDEO_EDIT_MODEL, editOnly: true, enabled: false },
    ];
    const result = await service.sync(VIDEO_PROMPT_TYPES, known, inUse);
    expect(result.unavailable).toEqual([MINI, VIDEO_EDIT_MODEL.id]);
    const models = prisma.videoPromptTypeModel.upsert.mock.calls.map((c: any) => c[0].create.modelId);
    expect(models).not.toContain(MINI);
  });
});

describe('VideoPromptTypeService.match', () => {
  it('embeds the request, searches pgvector and ranks the available models', async () => {
    const { service, prisma, client } = makeService();
    prisma.$queryRaw.mockResolvedValue([PRODUCT, FOOD]);
    const match = await service.match('mere perfume ka ad bana do', {}, 'r1');
    expect(client.embed).toHaveBeenCalledTimes(1);
    expect(match?.types[0].name).toBe('Product ad');
    expect(match?.models[0].modelId).toBe(MINI);
    // Same request again: the embedding is cached
    await service.match('mere perfume ka ad bana do', {}, 'r2');
    expect(client.embed).toHaveBeenCalledTimes(1);
  });

  it('a clip from the user’s photo forces "Animate a photo"', async () => {
    const { service, prisma } = makeService();
    prisma.$queryRaw.mockResolvedValue([PHOTO, PRODUCT]);
    const match = await service.match('isko animate karo', { fromImage: true }, 'r');
    expect(match?.types.map((t) => t.id)).toContain(ANIMATE_PHOTO_TYPE_ID);
  });

  it('a database or embedding failure returns null and pauses matching for a minute', async () => {
    const { service, prisma } = makeService();
    prisma.$queryRaw.mockRejectedValueOnce(new Error('relation "video_prompt_types" does not exist'));
    expect(await service.match('a cat', {}, 'r')).toBeNull();
    prisma.$queryRaw.mockResolvedValue([PRODUCT]);
    expect(await service.match('an ad', {}, 'r')).toBeNull();
    expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);
  });

  it('is off with ROUTER_VIDEO_PROMPT_TYPES=false, but on in free mode (videos are paid anyway)', async () => {
    expect(makeService({ ROUTER_VIDEO_PROMPT_TYPES: 'false' }).service.enabled).toBe(false);
    expect(await makeService({ ROUTER_VIDEO_PROMPT_TYPES: 'false' }).service.match('an ad')).toBeNull();
    expect(makeService({ ROUTER_FREE_MODE: 'true' }).service.enabled).toBe(true);
  });
});
