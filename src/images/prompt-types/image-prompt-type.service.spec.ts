// The embedding model, OpenRouter's model list and the database are mocked: these tests never
// call OpenRouter or Postgres (and never a paid model)
import { loadRoutingConfig } from '../../llm/config/routing.config.js';
import { loadOpenRouterSettings } from '../../llm/openrouter.settings.js';
import { EMBEDDING_DIMENSIONS } from '../../llm/prompt-types/prompt-type.service.js';
import { ALL_IMAGE_MODELS } from '../image-models.js';
import { BENCHMARK_COLUMNS, EDIT_FAMILY, IMAGE_PROMPT_TYPES } from './image-prompt-type-catalog.js';
import { combineImagePromptTypes, imageDataHashOf, imageModelRecord, ImagePromptTypeService, imageTextHashOf } from './image-prompt-type.service.js';

const vec = (fill = 0.01) => Array.from({ length: EMBEDDING_DIMENSIONS }, () => fill);
const scores = (...pairs: [string, number][]) => pairs.map(([modelId, score]) => ({ modelId, score }));

const LOGO = { id: 16, family: 'Marketing & Graphic Design', name: 'Logo', style: 'logo', similarity: 0.5, models: scores(['recraft', 9.5], ['flare', 9.1], ['gpt', 9.0]) };
const WORDMARK = { id: 145, family: 'Logo Design', name: 'Wordmark logo', style: 'logo', similarity: 0.48, models: scores(['recraft', 9.5], ['flare', 9.3], ['gpt', 9.0]) };
const FAR = { id: 80, family: 'Realistic Images', name: 'Landscape', style: 'photo', similarity: 0.2, models: scores(['krea', 9.3]) };
const BG = { id: 123, family: EDIT_FAMILY, name: 'Background removed', style: 'edit', similarity: 0.1, models: scores(['seedream', 9.2], ['gpt', 8.8]) };

describe('combineImagePromptTypes', () => {
  const opts = { minSimilarity: 0.2, topTypes: 3, margin: 0.05, temperature: 0.02 };

  it('ranks models by the closest types’ benchmark scores, the closest type counting most', () => {
    const match = combineImagePromptTypes([LOGO, WORDMARK, FAR], [], opts)!;
    expect(match.types.map((t) => t.id)).toEqual([16, 145]);
    expect(match.types[0]).toMatchObject({ name: 'Logo', style: 'logo' });
    expect(match.models.map((m) => m.modelId)).toEqual(['recraft', 'flare', 'gpt']);
    expect(match.models[0].score).toBe(9.5);
    // Flare: 9.1 (weight 1) and 9.3 (weight e^-1) → between the two, nearer 9.1
    expect(match.models[1].score).toBeGreaterThan(9.1);
    expect(match.models[1].score).toBeLessThan(9.2);
  });

  it('a picture being changed always counts the closest editing type', () => {
    const match = combineImagePromptTypes([LOGO, BG], [123], opts)!;
    expect(match.types.map((t) => t.id)).toEqual([123, 16]);
    expect(match.types[0].similarity).toBe(0.5);
    expect(match.models.map((m) => m.modelId)).toContain('seedream');
  });

  it('returns null when no type is close enough', () => {
    expect(combineImagePromptTypes([{ ...FAR, similarity: 0.1 }], [], opts)).toBeNull();
    expect(combineImagePromptTypes([], [], opts)).toBeNull();
  });
});

function makeService(env: Record<string, string> = {}) {
  const config = loadRoutingConfig({ ROUTER_ENGINE: 'leo', ...env });
  const client = { isConfigured: () => true, embed: vi.fn(async ({ input }: { input: string[] }) => input.map(() => vec())) };
  const prisma = {
    $queryRaw: vi.fn(),
    $executeRaw: vi.fn(async () => 1),
    $transaction: vi.fn(async (ops: unknown[]) => ops),
    imageModelInfo: { findMany: vi.fn(async () => []), upsert: vi.fn((x: unknown) => x) },
    imagePromptType: { upsert: vi.fn((x: unknown) => x), deleteMany: vi.fn(async () => ({ count: 0 })) },
    imagePromptTypeModel: { upsert: vi.fn((x: unknown) => x), deleteMany: vi.fn((x: unknown) => x) },
  };
  const service = new ImagePromptTypeService(prisma as any, client as any, loadOpenRouterSettings({ OPENROUTER_API_KEY: 'k' }), config);
  // OpenRouter lists every catalog model except the retired ones and Krea 2 Large
  const listed = ALL_IMAGE_MODELS.filter((m) => !m.retired && m.id !== 'krea/krea-2-large').map((m) => ({ id: m.id }));
  service.fetchImpl = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ data: listed }) })) as any;
  return { service, client, prisma, config };
}

describe('ImagePromptTypeService.sync', () => {
  it('stores every model once with its metadata, and marks the ones OpenRouter no longer lists', async () => {
    const { service, prisma } = makeService();
    prisma.$queryRaw.mockResolvedValue([]);
    const result = await service.sync();
    const upserts = prisma.imageModelInfo.upsert.mock.calls.map((c: any) => c[0]);
    expect(upserts).toHaveLength(ALL_IMAGE_MODELS.length);
    expect(new Set(upserts.map((u: any) => u.where.id)).size).toBe(ALL_IMAGE_MODELS.length);
    const row = (id: string) => upserts.find((u: any) => u.where.id === id).create;
    expect(row('krea/krea-2-large')).toMatchObject({ available: false, benchmarkName: 'Midjourney V8.2 / Niji 7', substituteFor: 'Midjourney V8.2 / Niji 7' });
    expect(row('openai/gpt-image-1-mini').available).toBe(false);
    expect(row('recraft/recraft-v4.1')).toMatchObject({ available: true, benchmarkName: 'Recraft V4.1', substituteFor: null, acceptsImages: true, provider: 'recraft' });
    expect(row('openai/gpt-image-2.6-sunburst')).toMatchObject({ costEstimated: true, transparent: true });
    expect(result.unavailable).toEqual(expect.arrayContaining(['krea/krea-2-large', 'openai/gpt-image-1-mini', 'x-ai/grok-imagine-image-quality']));
    expect(result.written).toBe(158);
  });

  it('writes each type with all 16 models ranked, and embeds the types in batches', async () => {
    const { service, prisma, client } = makeService();
    prisma.$queryRaw.mockResolvedValue([]);
    await service.sync();
    const logoModels = prisma.imagePromptTypeModel.upsert.mock.calls.map((c: any) => c[0]).filter((u: any) => u.where.promptTypeId_modelId.promptTypeId === 16);
    expect(logoModels).toHaveLength(16);
    expect(logoModels[0].create).toMatchObject({ modelId: 'recraft/recraft-v4.1', rank: 1, score: 9.5, recommended: true });
    expect(logoModels[5].create).toMatchObject({ rank: 6, weight: 0, recommended: false });
    // 158 types: three embedding calls of at most 64
    expect(client.embed).toHaveBeenCalledTimes(3);
    expect(client.embed.mock.calls.flatMap((c: any) => c[0].input)).toHaveLength(158);
  });

  it('skips unchanged types, and keeps the last known availability when the model list can’t be fetched', async () => {
    const { service, prisma, client, config } = makeService();
    const model = ALL_IMAGE_MODELS.find((m) => m.id === 'recraft/recraft-v4.1')!;
    const { createHash } = await import('node:crypto');
    const hash = createHash('sha256').update(JSON.stringify(imageModelRecord(model))).digest('hex');
    prisma.imageModelInfo.findMany.mockResolvedValue([{ id: model.id, dataHash: hash, available: false }] as any);
    prisma.$queryRaw.mockResolvedValue(
      IMAGE_PROMPT_TYPES.map((t) => ({ id: t.id, textHash: imageTextHashOf(t), dataHash: imageDataHashOf(t), embeddingModel: config.promptTypes.embeddingModel, hasEmbedding: true })),
    );
    service.fetchImpl = vi.fn(async () => {
      throw new Error('offline');
    }) as any;
    const result = await service.sync();
    expect(result).toMatchObject({ written: 0, embedded: 0 });
    expect(client.embed).not.toHaveBeenCalled();
    // Unchanged and no fresh list: Recraft keeps its stored state (not rewritten)
    expect(prisma.imageModelInfo.upsert.mock.calls.some((c: any) => c[0].where.id === model.id)).toBe(false);
  });

  it('every benchmark column is a model it stores', () => {
    const stored = new Set(ALL_IMAGE_MODELS.map((m) => m.id));
    for (const c of BENCHMARK_COLUMNS) expect(stored.has(c.modelId)).toBe(true);
  });
});

describe('ImagePromptTypeService.match', () => {
  it('embeds the request, searches pgvector and ranks the available models', async () => {
    const { service, prisma, client } = makeService();
    prisma.$queryRaw.mockResolvedValue([LOGO, WORDMARK]);
    const match = await service.match('mere cafe ka logo bana do', {}, 'r1');
    expect(client.embed).toHaveBeenCalledTimes(1);
    expect(match?.types[0].name).toBe('Logo');
    expect(match?.models[0].modelId).toBe('recraft');
    // Same request again: the embedding is cached
    await service.match('mere cafe ka logo bana do', {}, 'r2');
    expect(client.embed).toHaveBeenCalledTimes(1);
  });

  it('editing: the closest editing type counts even when another kind is closer', async () => {
    const { service, prisma } = makeService();
    prisma.$queryRaw.mockResolvedValue([LOGO, BG]);
    const match = await service.match('remove the background', { editing: true }, 'r');
    expect(match?.types.map((t) => t.id)).toContain(123);
  });

  it('a database or embedding failure returns null and pauses matching for a minute', async () => {
    const { service, prisma } = makeService();
    prisma.$queryRaw.mockRejectedValueOnce(new Error('relation "image_prompt_types" does not exist'));
    expect(await service.match('a cat', {}, 'r')).toBeNull();
    prisma.$queryRaw.mockResolvedValue([LOGO]);
    expect(await service.match('a logo', {}, 'r')).toBeNull();
    expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);
  });

  it('is off with ROUTER_IMAGE_PROMPT_TYPES=false, but on in free mode (pictures are paid anyway)', async () => {
    expect(makeService({ ROUTER_IMAGE_PROMPT_TYPES: 'false' }).service.enabled).toBe(false);
    expect(await makeService({ ROUTER_IMAGE_PROMPT_TYPES: 'false' }).service.match('a logo')).toBeNull();
    expect(makeService({ ROUTER_FREE_MODE: 'true' }).service.enabled).toBe(true);
  });
});
