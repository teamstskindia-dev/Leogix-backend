import { ConversationMemoryService, CLIENT_HISTORY_WINDOW } from './conversation-memory.service.js';
import { loadRoutingConfig } from '../llm/config/routing.config.js';

const CONV = 'conv-1';

function makeService(opts: { total: number; summarizedCount?: number; summary?: string | null; freeMode?: boolean }) {
  const prisma = {
    conversation: {
      findUnique: vi.fn().mockResolvedValue({ summary: opts.summary ?? null, summarizedCount: opts.summarizedCount ?? 0 }),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
    message: {
      count: vi.fn().mockResolvedValue(opts.total),
      findMany: vi.fn(async ({ skip, take }: { skip: number; take: number }) =>
        Array.from({ length: take }, (_, i) => ({
          role: (skip + i) % 2 === 0 ? 'user' : 'assistant',
          content: `message ${skip + i}`,
        })),
      ),
    },
  };
  const client = {
    isConfigured: () => true,
    complete: vi.fn().mockResolvedValue({ content: '- User is building a chat app' }),
  };
  const config = loadRoutingConfig(opts.freeMode ? { ROUTER_FREE_MODE: 'true' } : {});
  return { service: new ConversationMemoryService(prisma as any, client as any, config), prisma, client };
}

describe('ConversationMemoryService', () => {
  it('does nothing while the chat still fits in the history the client sends', async () => {
    const { service, client } = makeService({ total: CLIENT_HISTORY_WINDOW - 1 });
    expect(await service.refresh(CONV)).toBe(false);
    expect(client.complete).not.toHaveBeenCalled();
  });

  it('leaves no gap: messages just out of the window are already in the summary', async () => {
    // 3 messages past the window: before, they were in neither the window nor the summary
    const { service, prisma } = makeService({ total: CLIENT_HISTORY_WINDOW + 3 });
    expect(await service.refresh(CONV)).toBe(true);
    const { skip, take } = prisma.message.findMany.mock.calls[0][0];
    expect(skip).toBe(0);
    expect(take).toBeGreaterThanOrEqual(3);
  });

  it('folds the messages that left the window into the summary', async () => {
    const { service, prisma, client } = makeService({ total: CLIENT_HISTORY_WINDOW + 8, summary: '- Old note' });
    expect(await service.refresh(CONV)).toBe(true);

    expect(prisma.message.findMany.mock.calls[0][0]).toMatchObject({ skip: 0, take: 12 });
    const prompt = client.complete.mock.calls[0][0].messages[1].content as string;
    expect(prompt).toContain('- Old note');
    expect(prompt).toContain('User: message 0');
    expect(prompt).not.toContain(`message ${12}`); // well inside the window: not summarized yet
    expect(prisma.conversation.updateMany.mock.calls[0][0]).toEqual({
      where: { id: CONV, summarizedCount: 0 },
      data: { summary: '- User is building a chat app', summarizedCount: 12 },
    });
  });

  it('continues from where the last summary stopped', async () => {
    const { service, prisma } = makeService({ total: CLIENT_HISTORY_WINDOW + 20, summarizedCount: 12 });
    await service.refresh(CONV);
    expect(prisma.message.findMany.mock.calls[0][0]).toMatchObject({ skip: 12, take: 12 });
  });

  it('is off in free mode', async () => {
    const { service, client } = makeService({ total: 100, freeMode: true });
    expect(await service.refresh(CONV)).toBe(false);
    expect(client.complete).not.toHaveBeenCalled();
  });

  it('builds a context message only when there is a summary', () => {
    const { service } = makeService({ total: 0 });
    expect(service.contextMessage(null)).toBeUndefined();
    expect(service.contextMessage('  ')).toBeUndefined();
    expect(service.contextMessage('- likes Python')).toMatchObject({ role: 'system' });
  });
});
