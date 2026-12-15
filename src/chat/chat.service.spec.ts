import { NotFoundException } from '@nestjs/common';
import { ChatService, snippetAround } from './chat.service.js';

const OWNER = 'user-owner';
const OTHER = 'user-other';
const CONV_ID = '6f1c1f4e-8a6a-4f4e-9c55-2c1f6c1b8a10';

function makePrisma() {
  return {
    conversation: {
      findMany: vi.fn().mockResolvedValue([]),
      findFirst: vi.fn(),
      findUnique: vi.fn().mockResolvedValue({ id: CONV_ID }),
      create: vi.fn(),
      updateMany: vi.fn(),
      deleteMany: vi.fn(),
    },
    message: { findMany: vi.fn().mockResolvedValue([]) },
    attachment: { findMany: vi.fn().mockResolvedValue([]) },
  };
}

describe('ChatService ownership', () => {
  let prisma: ReturnType<typeof makePrisma>;
  let service: ChatService;

  beforeEach(() => {
    prisma = makePrisma();
    service = new ChatService(prisma as any);
  });

  it('lists only the requesting user conversations', async () => {
    await service.getAllConversations(OWNER);
    expect(prisma.conversation.findMany.mock.calls[0][0].where).toEqual({ userId: OWNER });
  });

  it('scopes getConversation by userId and 404s for other users', async () => {
    prisma.conversation.findFirst.mockResolvedValue(null);
    await expect(service.getConversation(CONV_ID, OTHER)).rejects.toBeInstanceOf(NotFoundException);
    expect(prisma.conversation.findFirst.mock.calls[0][0].where).toEqual({ id: CONV_ID, userId: OTHER });
  });

  it('refuses to update a conversation the user does not own', async () => {
    prisma.conversation.updateMany.mockResolvedValue({ count: 0 });
    await expect(service.updateConversation(CONV_ID, OTHER, { title: 'x' })).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  it('never lets the client change userId through update', async () => {
    const lastActive = new Date('2026-10-01T10:00:00Z');
    prisma.conversation.findFirst.mockResolvedValue({ updatedAt: lastActive });
    prisma.conversation.updateMany.mockResolvedValue({ count: 1 });
    await service.updateConversation(CONV_ID, OWNER, { title: 'Renamed', userId: OTHER } as any);
    expect(prisma.conversation.updateMany.mock.calls[0][0]).toEqual({
      where: { id: CONV_ID, userId: OWNER },
      data: { title: 'Renamed', model: undefined, pinnedAt: undefined, updatedAt: lastActive },
    });
  });

  it('pins and unpins without moving the chat to today', async () => {
    const lastActive = new Date('2026-10-01T10:00:00Z');
    prisma.conversation.findFirst.mockResolvedValue({ updatedAt: lastActive });
    prisma.conversation.updateMany.mockResolvedValue({ count: 1 });

    await service.updateConversation(CONV_ID, OWNER, { pinned: true });
    const pin = prisma.conversation.updateMany.mock.calls[0][0].data;
    expect(pin.pinnedAt).toBeInstanceOf(Date);
    expect(pin.updatedAt).toBe(lastActive);

    await service.updateConversation(CONV_ID, OWNER, { pinned: false });
    expect(prisma.conversation.updateMany.mock.calls[1][0].data.pinnedAt).toBeNull();
  });

  it('refuses to delete a conversation the user does not own', async () => {
    prisma.conversation.deleteMany.mockResolvedValue({ count: 0 });
    await expect(service.deleteConversation(CONV_ID, OTHER)).rejects.toBeInstanceOf(NotFoundException);
    expect(prisma.conversation.deleteMany.mock.calls[0][0].where).toEqual({ id: CONV_ID, userId: OTHER });
  });

  it("deletes the chat's files from storage with it, never another user's", async () => {
    const storage = { removeMany: vi.fn().mockResolvedValue(undefined), forget: vi.fn() };
    service = new ChatService(prisma as any, storage as any);
    prisma.attachment.findMany.mockResolvedValue([{ storagePath: `${OWNER}/generated/v.mp4` }]);
    prisma.conversation.deleteMany.mockResolvedValue({ count: 1 });
    await service.deleteConversation(CONV_ID, OWNER);
    expect(prisma.attachment.findMany.mock.calls[0][0].where).toEqual({ userId: OWNER, message: { conversationId: CONV_ID } });
    expect(storage.removeMany).toHaveBeenCalledWith([`${OWNER}/generated/v.mp4`]);

    // Not the owner: nothing is removed from storage
    storage.removeMany.mockClear();
    prisma.conversation.deleteMany.mockResolvedValue({ count: 0 });
    await expect(service.deleteConversation(CONV_ID, OTHER)).rejects.toBeInstanceOf(NotFoundException);
    expect(storage.removeMany).not.toHaveBeenCalled();
  });

  it('opens a chat with its latest page of messages, oldest first, and says whether older ones remain', async () => {
    const createdAt = new Date();
    const msg = (id: string) => ({ id, role: 'user', content: id, createdAt, model: null, attachments: [] });
    // Newest first, one more than the page asked for
    prisma.conversation.findFirst.mockResolvedValue({ id: CONV_ID, messages: [msg('m3'), msg('m2'), msg('m1')] });
    const chat = await service.getConversation(CONV_ID, OWNER, { limit: 2, before: '11111111-1111-4111-8111-111111111111' });
    const args = prisma.conversation.findFirst.mock.calls[0][0];
    expect(args.select.messages).toMatchObject({ take: 3, cursor: { id: '11111111-1111-4111-8111-111111111111' }, skip: 1 });
    expect(chat.messages.map((m) => m.id)).toEqual(['m2', 'm3']);
    expect(chat.hasMore).toBe(true);
  });
});

describe('ChatService search', () => {
  const day = 86_400_000;
  let prisma: ReturnType<typeof makePrisma>;
  let service: ChatService;

  beforeEach(() => {
    prisma = makePrisma();
    service = new ChatService(prisma as any);
  });

  it('only searches the requesting user chats, for each word', async () => {
    await service.searchConversations(OWNER, 'React  Hydration');
    const titleWhere = prisma.conversation.findMany.mock.calls[0][0].where;
    expect(titleWhere.userId).toBe(OWNER);
    expect(titleWhere.OR).toEqual([
      { title: { contains: 'react', mode: 'insensitive' } },
      { title: { contains: 'hydration', mode: 'insensitive' } },
    ]);
    expect(prisma.message.findMany.mock.calls[0][0].where.conversation).toEqual({ userId: OWNER });
  });

  it("finds a chat whose words are spread over the user's message, Leo's reply and the title", async () => {
    const at = new Date();
    const logoChat = { id: 'logo', title: 'News logo', updatedAt: at };
    prisma.conversation.findMany.mockResolvedValue([logoChat]);
    prisma.message.findMany.mockResolvedValue([
      { content: "Here's your Bharat Times news logo!", conversation: logoChat }, // Leo
      { content: 'logo banao news channel ka', conversation: logoChat }, // the user
      { content: 'Bharat ki history batao', conversation: { id: 'other', title: 'History', updatedAt: at } },
    ]);
    const results = await service.searchConversations(OWNER, 'bharat times logo');
    expect(results.map((r) => r.id)).toEqual(['logo']);
    expect(results[0].snippet).toBe("Here's your Bharat Times news logo!");
  });

  it('ranks chats with every word in one message above ones that only have them spread out', async () => {
    const at = new Date();
    const older = new Date(Date.now() - 1000);
    prisma.message.findMany.mockResolvedValue([
      { content: 'goa', conversation: { id: 'spread', title: 'A', updatedAt: at } },
      { content: 'trip', conversation: { id: 'spread', title: 'A', updatedAt: at } },
      { content: 'goa trip plan', conversation: { id: 'together', title: 'B', updatedAt: older } },
    ]);
    const results = await service.searchConversations(OWNER, 'goa trip');
    expect(results.map((r) => r.id)).toEqual(['together', 'spread']);
  });

  it('limits results to chats active in the last N days', async () => {
    const before = Date.now();
    await service.searchConversations(OWNER, 'budget', 30);
    const since: Date = prisma.conversation.findMany.mock.calls[0][0].where.updatedAt.gte;
    expect(before - since.getTime()).toBeGreaterThanOrEqual(30 * day - 1000);
    expect(prisma.message.findMany.mock.calls[0][0].where.conversation.updatedAt.gte).toEqual(since);
  });

  it('lists title matches first, then chats found by their messages, once each', async () => {
    const at = new Date();
    prisma.conversation.findMany.mockResolvedValue([{ id: 'a', title: 'Goa Budget', updatedAt: at }]);
    prisma.message.findMany.mockResolvedValue([
      { content: 'My budget is 20k', conversation: { id: 'b', title: 'Trip', updatedAt: at } },
      { content: 'budget again', conversation: { id: 'b', title: 'Trip', updatedAt: at } },
      { content: 'Total budget 15k', conversation: { id: 'a', title: 'Goa Budget', updatedAt: at } },
    ]);
    const results = await service.searchConversations(OWNER, 'budget');
    expect(results.map((r) => r.id)).toEqual(['a', 'b']);
    expect(results[0].snippet).toBe('Total budget 15k');
    expect(results[1].snippet).toBe('My budget is 20k');
  });

  it('returns nothing for a blank query', async () => {
    expect(await service.searchConversations(OWNER, '   ')).toEqual([]);
    expect(prisma.conversation.findMany).not.toHaveBeenCalled();
  });

  it('cuts a readable excerpt around the match', () => {
    const long = 'intro '.repeat(30) + 'the **deployment** step uses nginx' + ' tail'.repeat(40);
    const snip = snippetAround(long, ['nginx']);
    expect(snip.startsWith('…')).toBe(true);
    expect(snip.endsWith('…')).toBe(true);
    expect(snip).toContain('deployment step uses nginx');
  });
});

describe('ChatService feedback', () => {
  const MSG_ID = '0d6c2c55-1f7e-4c4b-9a43-5b1d2f3c4e5f';
  function make() {
    const prisma = {
      ...makePrisma(),
      message: { findMany: vi.fn().mockResolvedValue([]), findFirst: vi.fn() },
      messageFeedback: {
        findMany: vi.fn().mockResolvedValue([]),
        upsert: vi.fn().mockResolvedValue({}),
        deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
    };
    return { prisma, service: new ChatService(prisma as any) };
  }

  it('saves a rating only on a reply in the user own chat', async () => {
    const { prisma, service } = make();
    prisma.message.findFirst.mockResolvedValue({ id: MSG_ID });
    await expect(service.setFeedback(CONV_ID, MSG_ID, OWNER, 'down')).resolves.toEqual({ messageId: MSG_ID, feedback: 'down' });
    expect(prisma.message.findFirst.mock.calls[0][0].where).toEqual({
      id: MSG_ID,
      conversationId: CONV_ID,
      role: 'assistant',
      conversation: { userId: OWNER },
    });
    expect(prisma.messageFeedback.upsert.mock.calls[0][0]).toMatchObject({
      where: { messageId: MSG_ID },
      create: { messageId: MSG_ID, userId: OWNER, rating: 'down' },
      update: { rating: 'down' },
    });
  });

  it('404s for someone else reply and saves nothing', async () => {
    const { prisma, service } = make();
    prisma.message.findFirst.mockResolvedValue(null);
    await expect(service.setFeedback(CONV_ID, MSG_ID, OTHER, 'up')).rejects.toBeInstanceOf(NotFoundException);
    expect(prisma.messageFeedback.upsert).not.toHaveBeenCalled();
  });

  it('null takes the rating back', async () => {
    const { prisma, service } = make();
    prisma.message.findFirst.mockResolvedValue({ id: MSG_ID });
    await service.setFeedback(CONV_ID, MSG_ID, OWNER, null);
    expect(prisma.messageFeedback.deleteMany).toHaveBeenCalledWith({ where: { messageId: MSG_ID } });
    expect(prisma.messageFeedback.upsert).not.toHaveBeenCalled();
  });

  it('marks a GIF still being made as a GIF, and a video as a video', async () => {
    const { prisma, service } = make();
    const createdAt = new Date();
    prisma.conversation.findFirst.mockResolvedValue({
      id: CONV_ID,
      messages: [
        { id: 'gif', role: 'assistant', content: 'Your GIF is being created.', createdAt, model: 'video', videoJob: { gif: true }, attachments: [] },
        { id: 'clip', role: 'assistant', content: 'Your video is being created.', createdAt, model: 'video', videoJob: { gif: false }, attachments: [] },
      ],
    });
    prisma.messageFeedback.findMany.mockResolvedValue([]);
    const chat = await service.getConversation(CONV_ID, OWNER);
    expect(chat.messages[0]).toMatchObject({ id: 'clip', videoPending: true });
    expect(chat.messages[0]).not.toHaveProperty('videoGif');
    expect(chat.messages[1]).toMatchObject({ id: 'gif', videoPending: true, videoGif: true });
    expect(chat.messages[1]).not.toHaveProperty('videoJob');
  });

  it('shows saved ratings when a chat opens, and still opens it if they cannot be read', async () => {
    const { prisma, service } = make();
    const createdAt = new Date();
    prisma.conversation.findFirst.mockResolvedValue({
      id: CONV_ID,
      // The database returns the newest first; the chat shows them oldest first
      messages: [
        { id: 'other', role: 'assistant', content: 'yo', createdAt, model: 'x', attachments: [] },
        { id: MSG_ID, role: 'assistant', content: 'hi', createdAt, model: 'x', attachments: [] },
      ],
    });
    prisma.messageFeedback.findMany.mockResolvedValue([{ messageId: MSG_ID, rating: 'up' }]);
    const chat = await service.getConversation(CONV_ID, OWNER);
    expect(chat.messages[0]).toMatchObject({ id: MSG_ID, feedback: 'up' });
    expect(chat.messages[1]).not.toHaveProperty('feedback');

    prisma.messageFeedback.findMany.mockRejectedValue(new Error('relation "message_feedback" does not exist'));
    const again = await service.getConversation(CONV_ID, OWNER);
    expect(again.messages).toHaveLength(2);
    expect(again.messages[0]).not.toHaveProperty('feedback');
  });
});
