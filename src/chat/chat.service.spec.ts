import { NotFoundException } from '@nestjs/common';
import { ChatService } from './chat.service.js';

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
    prisma.conversation.updateMany.mockResolvedValue({ count: 1 });
    await service.updateConversation(CONV_ID, OWNER, { title: 'Renamed', userId: OTHER } as any);
    expect(prisma.conversation.updateMany.mock.calls[0][0]).toEqual({
      where: { id: CONV_ID, userId: OWNER },
      data: { title: 'Renamed', model: undefined },
    });
  });

  it('refuses to delete a conversation the user does not own', async () => {
    prisma.conversation.deleteMany.mockResolvedValue({ count: 0 });
    await expect(service.deleteConversation(CONV_ID, OTHER)).rejects.toBeInstanceOf(NotFoundException);
    expect(prisma.conversation.deleteMany.mock.calls[0][0].where).toEqual({ id: CONV_ID, userId: OTHER });
  });
});
