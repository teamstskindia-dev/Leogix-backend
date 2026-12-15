import { BadRequestException, Injectable, Logger, NotFoundException, Optional } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service.js';
import { StorageService } from '../uploads/storage.service.js';
import { DEFAULT_MODEL } from '../ai/models.js';
import { CreateConversationDto, type FeedbackRating, UpdateConversationDto } from './dto/conversation.dto.js';

const SEARCH_LIMIT = 30;
// Messages read per search (newest first) to find the chats that contain every word
const MESSAGE_SEARCH_LIMIT = 400;
// What the browser may see of a chat: never which model answered, nor the memory summary
const PUBLIC_CONVERSATION = { id: true, title: true, pinnedAt: true, projectId: true, createdAt: true, updatedAt: true } as const;
// A video reply still without its clip after this long was lost (e.g. a server restart)
const VIDEO_PENDING_MS = 10 * 60_000;
// Messages per page when a chat is opened (older ones load on request)
const MESSAGE_PAGE = 100;
const MAX_MESSAGE_PAGE = 200;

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
  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly storage?: StorageService,
  ) {}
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
   * Search the user's chats by title and by everything said in them, the user's messages and
   * Leo's replies alike. A chat matches when every word appears somewhere in it (title or any
   * message), so "bharat times logo" finds the chat where the user asked for a logo and Leo's reply
   * named Bharat Times. Chats with all the words in the title come first, then those with the most
   * words in one message, then the most recent.
   */
  async searchConversations(userId: string, query: string, days?: number) {
    const words = [...new Set(query.toLowerCase().split(/\s+/).filter(Boolean))].slice(0, 6);
    if (words.length === 0) return [];
    const recent = days ? { updatedAt: { gte: new Date(Date.now() - days * 86_400_000) } } : {};
    const owned = { userId, ...recent };

    // Two queries at once: chats with any word in the title, messages w
    // ith any word
    const [byTitle, byMessage] = await Promise.all([
      this.prisma.conversation.findMany({
        where: { ...owned, OR: words.map((w) => ({ title: { contains: w, mode: 'insensitive' as const } })) },
        orderBy: { updatedAt: 'desc' },
        take: 100,
        select: { id: true, title: true, updatedAt: true },
      }),
      this.prisma.message.findMany({
        where: {
          conversation: owned,
          OR: words.map((w) => ({ content: { contains: w, mode: 'insensitive' as const } })),
        },
        orderBy: { createdAt: 'desc' },
        take: MESSAGE_SEARCH_LIMIT,
        select: { content: true, conversation: { select: { id: true, title: true, updatedAt: true } } },
      }),
    ]);

    type Hit = { id: string; title: string; updatedAt: Date; found: Set<string>; titleHasAll: boolean; best?: { content: string; words: number } };
    const hits = new Map<string, Hit>();
    const hitFor = (c: { id: string; title: string; updatedAt: Date }) => {
      let hit = hits.get(c.id);
      if (!hit) hits.set(c.id, (hit = { ...c, found: new Set(), titleHasAll: false }));
      return hit;
    };
    for (const c of byTitle) {
      const title = c.title.toLowerCase();
      const inTitle = words.filter((w) => title.includes(w));
      const hit = hitFor(c);
      inTitle.forEach((w) => hit.found.add(w));
      hit.titleHasAll = inTitle.length === words.length;
    }
    // Newest first: of the messages with the most words, the latest one becomes the snippet
    for (const m of byMessage) {
      const text = m.content.toLowerCase();
      const inMessage = words.filter((w) => text.includes(w));
      if (!inMessage.length) continue;
      const hit = hitFor(m.conversation);
      inMessage.forEach((w) => hit.found.add(w));
      if (!hit.best || inMessage.length > hit.best.words) hit.best = { content: m.content, words: inMessage.length };
    }

    return [...hits.values()]
      .filter((h) => h.found.size === words.length)
      .sort(
        (a, b) =>
          Number(b.titleHasAll) - Number(a.titleHasAll) ||
          (b.best?.words ?? 0) - (a.best?.words ?? 0) ||
          b.updatedAt.getTime() - a.updatedAt.getTime(),
      )
      .slice(0, SEARCH_LIMIT)
      .map(({ id, title, updatedAt, best }) => ({ id, title, updatedAt, snippet: best ? snippetAround(best.content, words) : '' }));
  }

  /**
   * A chat with its latest messages (MESSAGE_PAGE by default). `before` (a message id from an
   * earlier page) returns the messages before it; `hasMore` says whether older ones remain.
   */
  async getConversation(id: string, userId: string, opts: { before?: string; limit?: number } = {}) {
    const limit = Math.min(Math.max(opts.limit ?? MESSAGE_PAGE, 1), MAX_MESSAGE_PAGE);
    const conversation = await this.prisma.conversation.findFirst({
      where: { id, userId },
      select: {
        ...PUBLIC_CONVERSATION,
        messages: {
          // Newest first (one extra to know whether older ones remain), shown oldest first below
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          take: limit + 1,
          ...(opts.before ? { cursor: { id: opts.before }, skip: 1 } : {}),
          select: {
            id: true,
            role: true,
            content: true,
            sources: true,
            createdAt: true,
            model: true,
            // A GIF still being made is shown as a GIF, not a video
            videoJob: { select: { gif: true } },
            attachments: { orderBy: { createdAt: 'asc' }, select: { id: true, name: true, kind: true, mimeType: true, size: true } },
          },
        },
      },
    });

    if (!conversation) {
      throw new NotFoundException('Conversation not found');
    }

    const hasMore = conversation.messages.length > limit;
    const page = conversation.messages.slice(0, limit).reverse();

    // The model stays server-side; the page only learns that a video is still being made, so it
    // can show progress and pick the clip up when it is ready
    const now = Date.now();
    const ratings = await this.feedbackFor(page.map((m) => m.id));
    return {
      ...conversation,
      hasMore,
      messages: page.map(({ model, videoJob, ...m }) => ({
        ...m,
        ...(model === 'video' && !m.attachments.length && now - m.createdAt.getTime() < VIDEO_PENDING_MS
          ? { videoPending: true, ...(videoJob?.gif ? { videoGif: true } : {}) }
          : {}),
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
    // The chat's files (uploads and what Leo made) are deleted with it: the database rows go by
    // cascade, the files in storage are removed here. Project files belong to no message and stay.
    const files = await this.prisma.attachment.findMany({
      where: { userId, message: { conversationId: id } },
      select: { storagePath: true },
    });
    const result = await this.prisma.conversation.deleteMany({
      where: { id, userId },
    });
    if (result.count === 0) {
      throw new NotFoundException('Conversation not found');
    }
    if (files.length && this.storage) {
      const paths = files.map((f) => f.storagePath);
      paths.forEach((p) => this.storage!.forget(p));
      void this.storage.removeMany(paths);
    }
    return { id, deleted: true };
  }

  private async getConversationSummary(id: string) {
    return await this.prisma.conversation.findUnique({ where: { id }, select: PUBLIC_CONVERSATION });
  }
}
