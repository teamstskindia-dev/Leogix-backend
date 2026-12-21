import { describe, expect, it, vi } from 'vitest';
import { AttachmentsService, LIBRARY_PAGE } from './attachments.service.js';

const USER = 'u-1';

function row(i: number, extra: Record<string, unknown> = {}) {
  return {
    id: `a-${i}`,
    name: `leo-${i}.png`,
    kind: 'image',
    mimeType: 'image/png',
    size: 100,
    createdAt: new Date(Date.UTC(2026, 10, 1, 0, 0, 100 - i)),
    extractedText: `prompt ${i}`,
    message: { conversationId: 'c-1', conversation: { title: 'Logo chat' } },
    ...extra,
  };
}

function makeService(rows: unknown[]) {
  const prisma = { attachment: { findMany: vi.fn().mockResolvedValue(rows) } };
  return { service: new AttachmentsService(prisma as any, {} as any), prisma };
}

describe('Library (everything Leo made)', () => {
  it("only the user's files on Leo's replies, newest first, with the prompt and the chat", async () => {
    const { service, prisma } = makeService([row(1)]);
    const page = await service.library(USER);
    const query = prisma.attachment.findMany.mock.calls[0][0];
    // A slide's photo is part of its presentation, not a picture of its own
    expect(query.where).toEqual({ userId: USER, message: { role: 'assistant' }, kind: { not: 'slide' } });
    expect(query.orderBy).toEqual({ createdAt: 'desc' });
    expect(page.items[0]).toMatchObject({ id: 'a-1', prompt: 'prompt 1', conversationId: 'c-1', conversationTitle: 'Logo chat' });
    expect(page.items[0]).not.toHaveProperty('extractedText');
    expect(page.nextBefore).toBeNull();
  });

  it('pages: one extra row means there is more, starting after the last one shown', async () => {
    const rows = Array.from({ length: LIBRARY_PAGE + 1 }, (_, i) => row(i));
    const { service } = makeService(rows);
    const page = await service.library(USER);
    expect(page.items).toHaveLength(LIBRARY_PAGE);
    expect(page.nextBefore).toBe(rows[LIBRARY_PAGE - 1].createdAt.toISOString());
  });

  it.each([
    ['image', { kind: 'image', NOT: { mimeType: 'image/gif' } }],
    ['gif', { mimeType: 'image/gif' }],
    ['video', { kind: 'video' }],
  ] as const)('filters %s', async (kind, filter) => {
    const { service, prisma } = makeService([]);
    const before = new Date('2026-11-10T00:00:00Z');
    await service.library(USER, { kind, before });
    expect(prisma.attachment.findMany.mock.calls[0][0].where).toEqual({
      userId: USER,
      message: { role: 'assistant' },
      kind: { not: 'slide' },
      createdAt: { lt: before },
      ...filter,
    });
  });
});
