// Video edit types in pgvector: the embedding model and the database are mocked, so these tests
// never call OpenRouter or Postgres (and never a paid model)
import { describe, expect, it, vi } from 'vitest';
import { loadRoutingConfig } from '../../llm/config/routing.config.js';
import { loadOpenRouterSettings } from '../../llm/openrouter.settings.js';
import { EMBEDDING_DIMENSIONS } from '../../llm/prompt-types/prompt-type.service.js';
import { VIDEO_EDIT_MODEL } from '../video-models.js';
import { VIDEO_EDIT_TYPES } from './video-edit-type-catalog.js';
import { videoEditDataHashOf, videoEditTextHashOf, VideoPromptTypeService } from './video-prompt-type.service.js';

const vec = (fill = 0.01) => Array.from({ length: EMBEDDING_DIMENSIONS }, () => fill);
const OMNI = VIDEO_EDIT_MODEL.id;

function makeService(env: Record<string, string> = {}) {
  const config = loadRoutingConfig({ ROUTER_ENGINE: 'leo', ...env });
  const client = { isConfigured: () => true, embed: vi.fn(async ({ input }: { input: string[] }) => input.map(() => vec())) };
  const prisma = {
    $queryRaw: vi.fn(async (): Promise<unknown[]> => []),
    $executeRaw: vi.fn(async () => 1),
    $transaction: vi.fn(async (ops: unknown[]) => ops),
    videoModelInfo: { findMany: vi.fn(async (): Promise<{ id: string }[]> => []), create: vi.fn(async (x: unknown) => x) },
    videoEditType: { upsert: vi.fn((x: unknown) => x), deleteMany: vi.fn(async () => ({ count: 0 })) },
    videoEditTypeModel: { upsert: vi.fn((x: unknown) => x), deleteMany: vi.fn((x: unknown) => x) },
  };
  const service = new VideoPromptTypeService(prisma as any, client as any, loadOpenRouterSettings({ OPENROUTER_API_KEY: 'k' }), config);
  return { service, client, prisma };
}

describe('VideoPromptTypeService.syncEditTypes', () => {
  it('writes every edit type with its route, scores only the changes the edit model makes, and embeds them in one call', async () => {
    const { service, client, prisma } = makeService();
    const result = await service.syncEditTypes();
    expect(result).toEqual({ written: VIDEO_EDIT_TYPES.length, removed: 0, embedded: VIDEO_EDIT_TYPES.length });
    // The edit model's row did not exist yet: created first, so the scores can refer to it
    expect(prisma.videoModelInfo.create).toHaveBeenCalledWith({ data: expect.objectContaining({ id: OMNI, editOnly: true, available: true }) });
    const face = prisma.videoEditType.upsert.mock.calls.map((c: any) => c[0]).find((u: any) => u.where.id === 1);
    expect(face.create).toMatchObject({ name: 'Face or person from a photo', route: 'face' });
    const scored = new Set(prisma.videoEditTypeModel.upsert.mock.calls.map((c: any) => c[0].create.editTypeId));
    expect([...scored].sort((a, b) => a - b)).toEqual(VIDEO_EDIT_TYPES.filter((t) => t.route === 'model').map((t) => t.id));
    expect(client.embed).toHaveBeenCalledTimes(1);
    expect((client.embed.mock.calls[0] as any)[0].input[0]).toContain('Change to an existing video: Face or person from a photo');
  });

  it('skips the types that did not change, and an existing model row is not created again', async () => {
    const { service, client, prisma } = makeService();
    prisma.videoModelInfo.findMany.mockResolvedValue([{ id: OMNI }]);
    prisma.$queryRaw.mockResolvedValue(
      VIDEO_EDIT_TYPES.map((t) => ({ id: t.id, textHash: videoEditTextHashOf(t), dataHash: videoEditDataHashOf(t), embeddingModel: 'openai/text-embedding-3-small', hasEmbedding: true })),
    );
    expect(await service.syncEditTypes()).toEqual({ written: 0, removed: 0, embedded: 0 });
    expect(prisma.videoModelInfo.create).not.toHaveBeenCalled();
    expect(client.embed).not.toHaveBeenCalled();
  });

  it('a type whose text changed loses its old embedding and is embedded again', async () => {
    const { service, client, prisma } = makeService();
    prisma.videoModelInfo.findMany.mockResolvedValue([{ id: OMNI }]);
    prisma.$queryRaw.mockResolvedValue(
      VIDEO_EDIT_TYPES.map((t) => ({ id: t.id, textHash: t.id === 9 ? 'old' : videoEditTextHashOf(t), dataHash: t.id === 9 ? 'old' : videoEditDataHashOf(t), embeddingModel: 'openai/text-embedding-3-small', hasEmbedding: true })),
    );
    expect(await service.syncEditTypes()).toEqual({ written: 1, removed: 0, embedded: 1 });
    expect(prisma.$executeRaw).toHaveBeenCalledTimes(2);
    expect((client.embed.mock.calls[0] as any)[0].input).toHaveLength(1);
  });
});

describe('VideoPromptTypeService.matchEdit', () => {
  const ROW = { id: 9, name: 'Text or title on screen', route: 'text', similarity: '0.61234', models: null };

  it('gives the closest kind of change with its route, and remembers the request’s embedding', async () => {
    const { service, client, prisma } = makeService();
    prisma.$queryRaw.mockResolvedValue([ROW, { id: 2, name: 'Clothes, colour or look', route: 'model', similarity: 0.4, models: [{ modelId: OMNI, score: 8 }] }]);
    expect(await service.matchEdit('AK Khushboo likh do', 'r1')).toEqual({ type: { id: 9, name: 'Text or title on screen', route: 'text', similarity: 0.612 }, models: [] });
    await service.matchEdit('AK Khushboo likh do', 'r2');
    expect(client.embed).toHaveBeenCalledTimes(1);
  });

  it('a change the edit model makes comes with its score', async () => {
    const { service, prisma } = makeService();
    prisma.$queryRaw.mockResolvedValue([{ id: 2, name: 'Clothes, colour or look', route: 'model', similarity: 0.55, models: [{ modelId: OMNI, score: 8 }] }]);
    expect((await service.matchEdit('shirt red kar do'))?.models).toEqual([{ modelId: OMNI, score: 8 }]);
  });

  it('nothing close enough: null', async () => {
    const { service, prisma } = makeService();
    prisma.$queryRaw.mockResolvedValue([{ ...ROW, similarity: 0.05 }]);
    expect(await service.matchEdit('hello')).toBeNull();
    prisma.$queryRaw.mockResolvedValue([]);
    expect(await service.matchEdit('hello again')).toBeNull();
  });

  it('a failure gives null and pauses matching for a while, instead of failing every request', async () => {
    const { service, prisma } = makeService();
    prisma.$queryRaw.mockRejectedValue(new Error('db down'));
    expect(await service.matchEdit('awaaz hata do')).toBeNull();
    expect(await service.matchEdit('awaaz hata do')).toBeNull();
    expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);
  });

  it('ROUTER_VIDEO_EDIT_TYPES=false turns it off: no embedding, no query', async () => {
    const { service, client, prisma } = makeService({ ROUTER_VIDEO_EDIT_TYPES: 'false' });
    expect(service.editsEnabled).toBe(false);
    expect(await service.matchEdit('awaaz hata do')).toBeNull();
    expect(client.embed).not.toHaveBeenCalled();
    expect(prisma.$queryRaw).not.toHaveBeenCalled();
  });
});
