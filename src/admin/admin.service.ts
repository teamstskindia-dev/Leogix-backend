import { Injectable } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service.js';
import { AttachmentsService } from '../uploads/attachments.service.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const PROMPT_PREVIEW_CHARS = 300;
// A prompt is stored before its answer is generated (and a regenerate reuses an older one)
const PROMPT_LOOKBACK_MS = 2 * DAY_MS;

export interface RequestFilter {
  days: number;
  // A user's id, or 'guest' for signed-out requests
  userId?: string;
  limit: number;
  before?: Date;
}

export interface MediaFilter {
  days?: number;
  userId?: string;
  kind?: 'all' | 'image' | 'video' | 'gif';
  search?: string;
  limit: number;
  before?: Date;
}

interface UsageRow {
  requests: number;
  costUsd: number;
  inputTokens: number;
  outputTokens: number;
}

const emptyUsage = (): UsageRow => ({ requests: 0, costUsd: 0, inputTokens: 0, outputTokens: 0 });

// The model that answered; requests that failed before answering keep the router's choice
const modelOf = (r: { finalModel: string | null; selectedModel: string }) => r.finalModel ?? r.selectedModel;

/**
 * Admin tracking: every user, what they spent, which models answered and what each prompt cost.
 * Costs come from llm_request_logs (one row per chat answer); prompt text from the saved chat.
 */
@Injectable()
export class AdminService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly attachments?: AttachmentsService,
  ) {}

  async overview(days: number) {
    const since = new Date(Date.now() - days * DAY_MS);
    const where = { createdAt: { gte: since } };
    const sums = { _count: { _all: true }, _sum: { actualCostUsd: true, actualInputTokens: true, actualOutputTokens: true } } as const;

    const [byUserModel, lastActive, users] = await Promise.all([
      this.prisma.llmRequestLog.groupBy({ by: ['userId', 'finalModel', 'selectedModel'], where, ...sums }),
      this.prisma.llmRequestLog.groupBy({ by: ['userId'], where, _max: { createdAt: true } }),
      this.prisma.user.findMany({
        orderBy: { createdAt: 'desc' },
        take: 2000,
        select: { id: true, email: true, name: true, role: true, plan: true, planExpiresAt: true, createdAt: true },
      }),
    ]);

    const totals = emptyUsage();
    const perUser = new Map<string, UsageRow & { models: Map<string, number> }>();
    const perModel = new Map<string, UsageRow>();
    for (const g of byUserModel) {
      const usage: UsageRow = {
        requests: g._count._all,
        costUsd: g._sum.actualCostUsd ?? 0,
        inputTokens: g._sum.actualInputTokens ?? 0,
        outputTokens: g._sum.actualOutputTokens ?? 0,
      };
      const model = modelOf(g);
      const userKey = g.userId ?? 'guest';
      const u = perUser.get(userKey) ?? { ...emptyUsage(), models: new Map<string, number>() };
      const m = perModel.get(model) ?? emptyUsage();
      for (const row of [totals, u, m]) {
        row.requests += usage.requests;
        row.costUsd += usage.costUsd;
        row.inputTokens += usage.inputTokens;
        row.outputTokens += usage.outputTokens;
      }
      u.models.set(model, (u.models.get(model) ?? 0) + usage.requests);
      perUser.set(userKey, u);
      perModel.set(model, m);
    }
    const lastActiveAt = new Map(lastActive.map((g) => [g.userId ?? 'guest', g._max.createdAt]));

    const summarize = (key: string) => {
      const u = perUser.get(key);
      const models = u ? [...u.models.entries()].sort((a, b) => b[1] - a[1]).map(([model, requests]) => ({ model, requests })) : [];
      return {
        requests: u?.requests ?? 0,
        costUsd: u?.costUsd ?? 0,
        inputTokens: u?.inputTokens ?? 0,
        outputTokens: u?.outputTokens ?? 0,
        models,
        lastActiveAt: lastActiveAt.get(key) ?? null,
      };
    };

    return {
      since: since.toISOString(),
      days,
      totals: { ...totals, users: users.length, activeUsers: [...perUser.keys()].filter((k) => k !== 'guest').length },
      byModel: [...perModel.entries()].map(([model, u]) => ({ model, ...u })).sort((a, b) => b.costUsd - a.costUsd || b.requests - a.requests),
      users: users
        .map((u) => ({ ...u, ...summarize(u.id) }))
        .sort((a, b) => b.costUsd - a.costUsd || b.requests - a.requests),
      guests: summarize('guest'),
    };
  }

  /** One row per chat answer, newest first, with the prompt it answered (saved chats only). */
  async requests(filter: RequestFilter) {
    const where: Prisma.LlmRequestLogWhereInput = {
      createdAt: { gte: new Date(Date.now() - filter.days * DAY_MS), ...(filter.before ? { lt: filter.before } : {}) },
      ...(filter.userId === 'guest' ? { userId: null } : filter.userId ? { userId: filter.userId } : {}),
    };
    const logs = await this.prisma.llmRequestLog.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      take: filter.limit,
      select: {
        id: true,
        createdAt: true,
        userId: true,
        conversationId: true,
        userTier: true,
        taskType: true,
        complexity: true,
        selectedModel: true,
        finalModel: true,
        status: true,
        errorKind: true,
        actualInputTokens: true,
        actualOutputTokens: true,
        actualCostUsd: true,
        estCostUsd: true,
        latencyMs: true,
      },
    });

    const userIds = [...new Set(logs.map((l) => l.userId).filter((id): id is string => !!id))];
    const users = userIds.length
      ? await this.prisma.user.findMany({ where: { id: { in: userIds } }, select: { id: true, email: true, name: true } })
      : [];
    const userById = new Map(users.map((u) => [u.id, u]));
    const prompts = await this.promptsFor(logs);

    return {
      requests: logs.map((l) => ({
        id: l.id,
        createdAt: l.createdAt,
        user: l.userId ? (userById.get(l.userId) ?? { id: l.userId, email: '(deleted user)', name: null }) : null,
        tier: l.userTier,
        model: modelOf(l),
        taskType: l.taskType,
        complexity: l.complexity,
        status: l.status,
        errorKind: l.errorKind,
        inputTokens: l.actualInputTokens,
        outputTokens: l.actualOutputTokens,
        costUsd: l.actualCostUsd,
        estCostUsd: l.estCostUsd,
        latencyMs: l.latencyMs,
        prompt: prompts.get(l.id) ?? null,
      })),
      // Pass as `before` to load the next page
      nextBefore: logs.length === filter.limit ? logs[logs.length - 1].createdAt.toISOString() : null,
    };
  }

  /**
   * Usage logs never hold prompt text, so it comes from the saved chat: the latest user message
   * in that conversation at the time of the request. Guest chats aren't saved, so they have none.
   */
  private async promptsFor(logs: { id: string; createdAt: Date; conversationId: string | null }[]) {
    const out = new Map<string, string>();
    const withChat = logs.filter((l) => l.conversationId);
    if (!withChat.length) return out;

    const times = withChat.map((l) => l.createdAt.getTime());
    const messages = await this.prisma.message.findMany({
      where: {
        conversationId: { in: [...new Set(withChat.map((l) => l.conversationId!))] },
        role: 'user',
        createdAt: { gte: new Date(Math.min(...times) - PROMPT_LOOKBACK_MS), lte: new Date(Math.max(...times)) },
      },
      orderBy: { createdAt: 'asc' },
      select: { conversationId: true, content: true, createdAt: true, _count: { select: { attachments: true } } },
    });
    const byChat = new Map<string, typeof messages>();
    for (const m of messages) byChat.set(m.conversationId, [...(byChat.get(m.conversationId) ?? []), m]);

    for (const l of withChat) {
      const prompt = byChat
        .get(l.conversationId!)
        ?.filter((m) => m.createdAt <= l.createdAt)
        .at(-1);
      if (!prompt) continue;
      const files = prompt._count.attachments ? ` [${prompt._count.attachments} file(s) attached]` : '';
      const text = prompt.content.trim() || '(file only)';
      out.set(l.id, (text.length > PROMPT_PREVIEW_CHARS ? `${text.slice(0, PROMPT_PREVIEW_CHARS)}…` : text) + files);
    }
    return out;
  }

  /**
   * All images, videos, and GIFs generated across all users.
   */
  async media(filter: MediaFilter) {
    const since = filter.days && filter.days > 0 ? new Date(Date.now() - filter.days * DAY_MS) : undefined;

    // Base conditions that define generated media across users:
    // Files created by Leo for an assistant message, or stored in the /generated/ folder
    const baseConditions: Prisma.AttachmentWhereInput[] = [
      {
        OR: [
          { message: { role: 'assistant' } },
          { storagePath: { contains: '/generated/' } },
        ],
      },
    ];

    if (filter.userId) {
      baseConditions.push({ userId: filter.userId });
    }

    if (since) {
      baseConditions.push({ createdAt: { gte: since } });
    }

    if (filter.kind && filter.kind !== 'all') {
      if (filter.kind === 'gif') {
        baseConditions.push({ mimeType: 'image/gif' });
      } else if (filter.kind === 'video') {
        baseConditions.push({
          OR: [{ kind: 'video' }, { mimeType: { startsWith: 'video/' } }],
        });
      } else if (filter.kind === 'image') {
        baseConditions.push({
          kind: 'image',
          NOT: { mimeType: 'image/gif' },
        });
      }
    }

    if (filter.search?.trim()) {
      const term = filter.search.trim();
      baseConditions.push({
        OR: [
          { extractedText: { contains: term, mode: 'insensitive' } },
          { name: { contains: term, mode: 'insensitive' } },
          { user: { email: { contains: term, mode: 'insensitive' } } },
          { user: { name: { contains: term, mode: 'insensitive' } } },
          { message: { conversation: { title: { contains: term, mode: 'insensitive' } } } },
        ],
      });
    }

    const statsBaseConditions: Prisma.AttachmentWhereInput[] = [
      {
        OR: [
          { message: { role: 'assistant' } },
          { storagePath: { contains: '/generated/' } },
        ],
      },
    ];
    if (filter.userId) statsBaseConditions.push({ userId: filter.userId });
    if (since) statsBaseConditions.push({ createdAt: { gte: since } });

    const statsWhere: Prisma.AttachmentWhereInput = { AND: statsBaseConditions };

    const queryConditions = [...baseConditions];
    if (filter.before) {
      queryConditions.push({ createdAt: { lt: filter.before } });
    }
    const where: Prisma.AttachmentWhereInput = { AND: queryConditions };

    const [totalCount, gifsCount, videosCount, imagesCount, creators, rows] = await Promise.all([
      this.prisma.attachment.count({ where: statsWhere }),
      this.prisma.attachment.count({ where: { AND: [...statsBaseConditions, { mimeType: 'image/gif' }] } }),
      this.prisma.attachment.count({
        where: { AND: [...statsBaseConditions, { OR: [{ kind: 'video' }, { mimeType: { startsWith: 'video/' } }] }] },
      }),
      this.prisma.attachment.count({
        where: { AND: [...statsBaseConditions, { kind: 'image', NOT: { mimeType: 'image/gif' } }] },
      }),
      this.prisma.attachment.groupBy({
        by: ['userId'],
        where: statsWhere,
      }),
      this.prisma.attachment.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        take: filter.limit + 1,
        select: {
          id: true,
          name: true,
          kind: true,
          mimeType: true,
          size: true,
          createdAt: true,
          extractedText: true,
          user: {
            select: {
              id: true,
              email: true,
              name: true,
              avatarUrl: true,
            },
          },
          message: {
            select: {
              conversationId: true,
              conversation: {
                select: {
                  title: true,
                },
              },
            },
          },
        },
      }),
    ]);

    // For rows where extractedText was not saved in older records, recover the prompt from the preceding user chat message
    const missingPromptRows = rows.filter((r) => !r.extractedText && r.message?.conversationId);
    if (missingPromptRows.length > 0) {
      const convIds = [...new Set(missingPromptRows.map((r) => r.message!.conversationId).filter((id): id is string => !!id))];
      if (convIds.length > 0) {
        const userMessages = await this.prisma.message.findMany({
          where: {
            conversationId: { in: convIds },
            role: 'user',
          },
          orderBy: { createdAt: 'asc' },
          select: {
            conversationId: true,
            content: true,
            createdAt: true,
          },
        });
        const msgsByConv = new Map<string, typeof userMessages>();
        for (const m of userMessages) {
          msgsByConv.set(m.conversationId, [...(msgsByConv.get(m.conversationId) ?? []), m]);
        }
        for (const r of missingPromptRows) {
          const msgs = msgsByConv.get(r.message!.conversationId);
          const prev = msgs?.filter((m) => m.createdAt <= r.createdAt).at(-1);
          if (prev?.content?.trim()) {
            r.extractedText = prev.content.trim();
          }
        }
      }
    }

    const page = rows.slice(0, filter.limit);
    const nextBefore = rows.length > filter.limit ? page[page.length - 1].createdAt.toISOString() : null;

    const items = page.map((r) => {
      const isGif = r.mimeType === 'image/gif';
      const isVideo = r.kind === 'video' || r.mimeType.startsWith('video/');
      const mediaType = isGif ? 'gif' : isVideo ? 'video' : 'image';
      return {
        id: r.id,
        name: r.name,
        kind: mediaType,
        mimeType: r.mimeType,
        size: r.size,
        prompt: r.extractedText,
        createdAt: r.createdAt.toISOString(),
        user: r.user,
        conversationId: r.message?.conversationId ?? null,
        conversationTitle: r.message?.conversation?.title ?? null,
      };
    });

    return {
      items,
      stats: {
        total: totalCount,
        images: imagesCount,
        videos: videosCount,
        gifs: gifsCount,
        creators: creators.length,
      },
      nextBefore,
    };
  }

  async mediaContent(id: string) {
    if (!this.attachments) throw new Error('AttachmentsService is not available');
    return await this.attachments.contentForAdmin(id);
  }
}
