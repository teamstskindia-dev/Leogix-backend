import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service.js';
import { DEFAULT_MODEL } from '../ai/models.js';
import { CreateConversationDto, type FeedbackRating, UpdateConversationDto } from './dto/conversation.dto.js';

const SEARCH_LIMIT = 30;
// What the browser may see of a chat: never which model answered, nor the memory summary
const PUBLIC_CONVERSATION = { id: true, title: true, pinnedAt: true, projectId: true, createdAt: true, updatedAt: true } as const;
// A video reply still without its clip after this long was lost (e.g. a server restart)
const VIDEO_PENDING_MS = 10 * 60_000;

/** A short plain-text excerpt of a message around the first matched word. */
export function snippetAround(content: string, words: string[], before = 40, after = 90) {
  const text = content
    .replace(/```\w*/g, '') // code fences and their language tag
    .replace(/[*_#>`|]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  const lower = text.toLowerCase();
  const hits = words.map((w) => lower.indexOf(w)).filter((i) => i >= 0);
  const hit = hits.length ? Math.min(...hits) : 0;
  const start = Math.max(0, hit - before);
  const end = Math.min(text.length, hit + after);
  return (start > 0 ? '…' : '') + text.slice(start, end).trim() + (end < text.length ? '…' : '');
}

// Every query is scoped by userId, so a user can only ever see or touch their own conversations
@Injectable()
export class ChatService {
  private readonly logger = new Logger(ChatService.name);

  constructor(private readonly prisma: PrismaService) {}

  async getAllConversations(userId: string) {
    return await this.prisma.conversation.findMany({
      where: { userId },
      orderBy: { updatedAt: 'desc' },
      take: 200,
      select: {
        ...PUBLIC_CONVERSATION,
        messages: {
          take: 1,
          orderBy: { createdAt: 'desc' },
          select: {
            content: true,
            createdAt: true,
          },
        },
      },
    });
  }

  /**
   * Search the user's chats by title and message text. Every word must appear (in the title, or
   * together in one message). Title hits come first, then chats by their latest matching message.
   */
  async searchConversations(userId: string, query: string, days?: number) {
    const words = query.toLowerCase().split(/\s+/).filter(Boolean).slice(0, 6);
    if (words.length === 0) return [];
    const recent = days ? { updatedAt: { gte: new Date(Date.now() - days * 86_400_000) } } : {};
    const owned = { userId, ...recent };

    const [byTitle, byMessage] = await Promise.all([
      this.prisma.conversation.findMany({
        where: { ...owned, AND: words.map((w) => ({ title: { contains: w, mode: 'insensitive' as const } })) },
        orderBy: { updatedAt: 'desc' },
        take: SEARCH_LIMIT,
        select: { id: true, title: true, updatedAt: true },
      }),
      this.prisma.message.findMany({
        where: {
          conversation: owned,
          AND: words.map((w) => ({ content: { contains: w, mode: 'insensitive' as const } })),
        },
        orderBy: { createdAt: 'desc' },
        take: 100,
        select: { content: true, conversation: { select: { id: true, title: true, updatedAt: true } } },
      }),
    ]);

    const results = new Map<string, { id: string; title: string; updatedAt: Date; snippet: string }>();
    for (const c of byTitle) results.set(c.id, { ...c, snippet: '' });
    for (const m of byMessage) {
      const existing = results.get(m.conversation.id);
      if (existing) {
        if (!existing.snippet) existing.snippet = snippetAround(m.content, words);
      } else if (results.size < SEARCH_LIMIT) {
        results.set(m.conversation.id, { ...m.conversation, snippet: snippetAround(m.content, words) });
      }
    }
    return [...results.values()];
  }

  async getConversation(id: string, userId: string) {
    const conversation = await this.prisma.conversation.findFirst({
      where: { id, userId },
      select: {
        ...PUBLIC_CONVERSATION,
        messages: {
          orderBy: { createdAt: 'asc' },
          select: {
            id: true,
            role: true,
            content: true,
            sources: true,
            createdAt: true,
            model: true,
            attachments: { orderBy: { createdAt: 'asc' }, select: { id: true, name: true, kind: true, mimeType: true, size: true } },
          },
        },
      },
    });

    if (!conversation) {
      throw new NotFoundException('Conversation not found');
    }

    // The model stays server-side; the page only learns that a video is still being made, so it
    // can show progress and pick the clip up when it is ready
    const now = Date.now();
    const ratings = await this.feedbackFor(conversation.messages.map((m) => m.id));
    return {
      ...conversation,
      messages: conversation.messages.map(({ model, ...m }) => ({
        ...m,
        ...(model === 'video' && !m.attachments.length && now - m.createdAt.getTime() < VIDEO_PENDING_MS ? { videoPending: true } : {}),
        ...(ratings.has(m.id) ? { feedback: ratings.get(m.id) } : {}),
      })),
    };
  }

  /** The user's thumbs up / down on replies. Never breaks opening a chat (e.g. before the table exists). */
  private async feedbackFor(messageIds: string[]): Promise<Map<string, string>> {
    if (!messageIds.length) return new Map();
    try {
      const rows = await this.prisma.messageFeedback.findMany({
        where: { messageId: { in: messageIds } },
        select: { messageId: true, rating: true },
      });
      return new Map(rows.map((r) => [r.messageId, r.rating]));
    } catch (err) {
      this.logger.warn(`Could not load feedback: ${(err as Error).message}`);
      return new Map();
    }
  }

  /** Thumbs up / down on one of Leo's replies in the user's own chat; null clears it. */
  async setFeedback(conversationId: string, messageId: string, userId: string, rating: FeedbackRating | null) {
    const message = await this.prisma.message.findFirst({
      where: { id: messageId, conversationId, role: 'assistant', conversation: { userId } },
      select: { id: true },
    });
    if (!message) throw new NotFoundException('Message not found');
    if (rating === null) {
      await this.prisma.messageFeedback.deleteMany({ where: { messageId } });
    } else {
      await this.prisma.messageFeedback.upsert({
        where: { messageId },
        create: { messageId, userId, rating },
        update: { rating },
      });
    }
    return { messageId, feedback: rating };
  }

  async createConversation(userId: string, data: CreateConversationDto) {
    return await this.prisma.conversation.create({
      data: {
        title: data.title || 'New Chat',
        model: data.model || DEFAULT_MODEL,
        userId,
      },
      select: PUBLIC_CONVERSATION,
    });
  }

  async updateConversation(id: string, userId: string, data: UpdateConversationDto) {
    const existing = await this.prisma.conversation.findFirst({ where: { id, userId }, select: { updatedAt: true } });
    if (!existing) {
      throw new NotFoundException('Conversation not found');
    }
    // Only into a project of the same user
    if (data.projectId) {
      const project = await this.prisma.project.findFirst({ where: { id: data.projectId, userId }, select: { id: true } });
      if (!project) throw new BadRequestException('Project not found');
    }
    const result = await this.prisma.conversation.updateMany({
      where: { id, userId },
      data: {
        title: data.title,
        model: data.model,
        pinnedAt: data.pinned === undefined ? undefined : data.pinned ? new Date() : null,
        projectId: data.projectId,
        // Renaming or pinning isn't activity: keep the chat in its date group
        updatedAt: existing.updatedAt,
      },
    });
    if (result.count === 0) {
      throw new NotFoundException('Conversation not found');
    }
    return await this.getConversationSummary(id);
  }

  async deleteConversation(id: string, userId: string) {
    const result = await this.prisma.conversation.deleteMany({
      where: { id, userId },
    });
    if (result.count === 0) {
      throw new NotFoundException('Conversation not found');
    }
    return { id, deleted: true };
  }

  private async getConversationSummary(id: string) {
    return await this.prisma.conversation.findUnique({ where: { id }, select: PUBLIC_CONVERSATION });
  }
}
