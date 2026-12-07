// The embedding model and the database are mocked: these tests never call OpenRouter or Postgres
import { loadRoutingConfig } from '../config/routing.config.js';
import { MODEL_CATALOG } from '../config/model-catalog.js';
import { loadOpenRouterSettings } from '../openrouter.settings.js';
import { ModelRegistryService } from '../model-registry.service.js';
import { PROMPT_TYPES, type PromptTypeSpec } from './prompt-type-catalog.js';
import {
  combinePromptTypes,
  dataHashOf,
  EMBEDDING_DIMENSIONS,
  PromptTypeService,
  textHashOf,
  type PromptTypeRow,
} from './prompt-type.service.js';

const vec = (fill = 0.01) => Array.from({ length: EMBEDDING_DIMENSIONS }, () => fill);
const models = (...pairs: [string, number][]) => pairs.map(([modelId, weight]) => ({ modelId, weight, inputPerMTok: 1, outputPerMTok: 2 }));

const CODING: PromptTypeRow = { id: 37, family: 'Task type', name: 'Coding', similarity: 0.6, models: models(['a', 60], ['b', 40]) };
const CODE: PromptTypeRow = { id: 26, family: 'Output format', name: 'Code', similarity: '0.4', models: models(['b', 50], ['c', 50]) };
const FAR: PromptTypeRow = { id: 1, family: 'Interaction mode', name: 'Casual / chat prompt', similarity: 0.1, models: models(['d', 100]) };

describe('combinePromptTypes', () => {
  const opts = { minSimilarity: 0.3, topTypes: 3, margin: 0.05, temperature: 0.02 };

  it('a type much further away than the closest one does not count', () => {
    const match = combinePromptTypes([CODING, CODE, FAR], [], opts)!;
    expect(match.types.map((t) => t.id)).toEqual([37]);
    expect(match.models.map((m) => [m.modelId, m.percent])).toEqual([['a', 60], ['b', 40]]);
  });

  it('types nearly as close are combined, the closest one counting most', () => {
    const near: PromptTypeRow = { ...CODE, similarity: 0.58 };
    const match = combinePromptTypes([CODING, near], [], opts)!;
    expect(match.types.map((t) => t.id)).toEqual([37, 26]);
    // weights 1 and e^-1 (0.368): a 60/1.368 = 43.9; b (40 + 0.368*50)/1.368 = 42.7; c 0.368*50/1.368 = 13.4
    expect(match.models.map((m) => [m.modelId, m.percent])).toEqual([['a', 43.9], ['b', 42.7], ['c', 13.4]]);
  });

  it('uses only the closest types', () => {
    const near: PromptTypeRow = { ...CODE, similarity: 0.58 };
    expect(combinePromptTypes([CODING, near], [], { ...opts, topTypes: 1 })!.types.map((t) => t.id)).toEqual([37]);
  });

  it('a clear match with low similarity still counts (short prompt vs long description, Dec 2026)', () => {
    // The real request "mujhe ek php ka page bana ke do with modern design and layout": Coding was
    // closest at only 0.35; a bar of 0.3 on every type also let Template-fill and Table in equally,
    // and their models (claude-haiku) outvoted Coding's own
    const coding: PromptTypeRow = { ...CODING, similarity: 0.35, models: models(['sonnet', 26], ['kimi', 22], ['v4-pro', 20], ['qwen-coder', 18], ['v3.2', 14]) };
    const template: PromptTypeRow = { id: 27, family: 'Output format', name: 'Template-fill', similarity: 0.33, models: models(['haiku', 30], ['oss-120b', 22], ['gpt-5-mini', 20], ['flash-lite', 16], ['v3.2', 12]) };
    const table: PromptTypeRow = { id: 24, family: 'Output format', name: 'Table', similarity: 0.3, models: models(['haiku', 28], ['gpt-5-mini', 24], ['v3.2', 20], ['sonnet', 16], ['flash-lite', 12]) };
    const match = combinePromptTypes([coding, template, table], [], { ...opts, minSimilarity: 0.2 })!;
    const rank = match.models.map((m) => m.modelId);
    expect(rank.slice(0, 2)).toEqual(['sonnet', 'kimi']);
    expect(rank.indexOf('kimi')).toBeLessThan(rank.indexOf('haiku'));
  });

  it('returns null when no type is close enough', () => {
    expect(combinePromptTypes([FAR], [], opts)).toBeNull();
    expect(combinePromptTypes([], [], opts)).toBeNull();
  });

  it('always counts a type the hints require, as close as the best match', () => {
    const image: PromptTypeRow = { id: 50, family: 'Context-based', name: 'Image + text', similarity: 0.05, models: models(['v', 100]) };
    const match = combinePromptTypes([image, CODING], [50], opts)!;
    expect(match.types).toEqual([
      { id: 50, family: 'Context-based', name: 'Image + text', similarity: 0.6 },
      { id: 37, family: 'Task type', name: 'Coding', similarity: 0.6 },
    ]);
    expect(match.models[0]).toMatchObject({ modelId: 'v', percent: 50 });
  });
});

function makeService(env: Record<string, string> = {}) {
  const config = loadRoutingConfig({ ROUTER_ENGINE: 'leo', ...env });
  const registry = new ModelRegistryService(config, loadOpenRouterSettings({ OPENROUTER_API_KEY: 'test-key' }), MODEL_CATALOG);
  registry.fetchImpl = vi.fn().mockRejectedValue(new Error('offline')) as any;
  const client = { isConfigured: () => true, embed: vi.fn(async ({ input }: { input: string[] }) => input.map(() => vec())) };
  const prisma = {
    $queryRaw: vi.fn(),
    $executeRaw: vi.fn().mockResolvedValue(1),
    $transaction: vi.fn(async (ops: unknown[]) => Promise.all(ops)),
    promptType: { upsert: vi.fn().mockResolvedValue({}), deleteMany: vi.fn().mockResolvedValue({ count: 0 }) },
    promptTypeModel: {
      upsert: vi.fn().mockResolvedValue({}),
      deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
      updateMany: vi.fn().mockResolvedValue({ count: 0 }),
    },
  };
  const service = new PromptTypeService(prisma as any, client as any, registry, config);
  return { service, client, prisma, config };
}

describe('PromptTypeService.match', () => {
  it('embeds the prompt, searches pgvector and returns the combined models', async () => {
    const { service, client, prisma } = makeService();
    prisma.$queryRaw.mockResolvedValue([CODING, CODE]);
    const match = await service.match('react mein login form bana do', {}, 'r1');
    expect(client.embed).toHaveBeenCalledWith(expect.objectContaining({ model: 'openai/text-embedding-3-small', input: ['react mein login form bana do'] }));
    // Coding (0.6) is far closer than Code (0.4): its own top model answers
    expect(match!.types.map((t) => t.name)).toEqual(['Coding']);
    expect(match!.models[0].modelId).toBe('a');
  });

  it('reuses the embedding of a prompt it has seen', async () => {
    const { service, client, prisma } = makeService();
    prisma.$queryRaw.mockResolvedValue([CODING]);
    await service.match('same prompt');
    await service.match('same   prompt ');
    expect(client.embed).toHaveBeenCalledTimes(1);
    expect(prisma.$queryRaw).toHaveBeenCalledTimes(2);
  });

  it('returns null and pauses after a failure, so later prompts are not slowed down', async () => {
    const { service, client } = makeService();
    client.embed.mockRejectedValueOnce(new Error('timeout'));
    expect(await service.match('first')).toBeNull();
    expect(await service.match('second')).toBeNull();
    expect(client.embed).toHaveBeenCalledTimes(1);
  });

  it('rejects an embedding of the wrong size', async () => {
    const { service, client } = makeService();
    client.embed.mockResolvedValueOnce([[0.1, 0.2]]);
    expect(await service.match('hello')).toBeNull();
  });

  it('does nothing when prompt types are off', async () => {
    const { service, client } = makeService({ ROUTER_PROMPT_TYPES: 'false' });
    expect(await service.match('hello')).toBeNull();
    expect(client.embed).not.toHaveBeenCalled();
  });
});

describe('PromptTypeService.sync', () => {
  const catalog: PromptTypeSpec[] = PROMPT_TYPES.slice(0, 2);

  it('writes every type with its models, percentages and prices, and embeds them', async () => {
    const { service, client, prisma } = makeService();
    prisma.$queryRaw.mockResolvedValue([]);
    const result = await service.sync(catalog);
    expect(result).toMatchObject({ written: 2, embedded: 2 });
    expect(client.embed).toHaveBeenCalledTimes(1);
    expect(client.embed.mock.calls[0][0].input).toHaveLength(2);
    expect(prisma.promptTypeModel.upsert).toHaveBeenCalledTimes(10);
    const first = prisma.promptTypeModel.upsert.mock.calls[0][0];
    expect(first.create).toMatchObject({
      promptTypeId: 1,
      modelId: catalog[0].models[0].id,
      rank: 1,
      weight: catalog[0].models[0].weight,
      pricingSource: 'fallback',
    });
    expect(first.create.inputPerMTok).toBeGreaterThan(0);
    // One embedding written per type
    expect(prisma.$executeRaw).toHaveBeenCalledTimes(2);
  });

  it('leaves unchanged types alone', async () => {
    const { service, client, prisma } = makeService();
    prisma.$queryRaw.mockResolvedValue(
      catalog.map((t) => ({ id: t.id, textHash: textHashOf(t), dataHash: dataHashOf(t), embeddingModel: 'openai/text-embedding-3-small', hasEmbedding: true })),
    );
    const result = await service.sync(catalog);
    expect(result).toMatchObject({ written: 0, embedded: 0 });
    expect(client.embed).not.toHaveBeenCalled();
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('re-embeds a type whose text changed and clears its old embedding', async () => {
    const { service, client, prisma } = makeService();
    const [a, b] = catalog;
    prisma.$queryRaw.mockResolvedValue([
      { id: a.id, textHash: 'old', dataHash: 'old', embeddingModel: 'openai/text-embedding-3-small', hasEmbedding: true },
      { id: b.id, textHash: textHashOf(b), dataHash: dataHashOf(b), embeddingModel: 'openai/text-embedding-3-small', hasEmbedding: true },
    ]);
    const result = await service.sync(catalog);
    expect(result).toMatchObject({ written: 1, embedded: 1 });
    expect(client.embed.mock.calls[0][0].input[0]).toContain(a.name);
    // NULL inside the transaction, then the new embedding
    expect(prisma.$executeRaw).toHaveBeenCalledTimes(2);
  });

  it('fails when the embedding model returns the wrong number of dimensions', async () => {
    const { service, client, prisma } = makeService();
    prisma.$queryRaw.mockResolvedValue([]);
    client.embed.mockResolvedValueOnce([[1, 2, 3], [1, 2, 3]]);
    await expect(service.sync(catalog)).rejects.toThrow(/dimensions/);
  });
});
