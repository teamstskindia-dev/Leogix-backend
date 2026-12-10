import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service.js';
import { AttachmentsService } from '../uploads/attachments.service.js';
import { effectiveRole } from '../auth/admin.js';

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
const shortModel = (id: string) => id.split('/').pop() ?? id;

/**
 * Admin tracking: every user, what they spent, which models answered and what each prompt cost.
 * Costs come from llm_request_logs (one row per chat answer); prompt text from the saved chat.
 */
@Injectable()
export class AdminService {
  private readonly logger = new Logger(AdminService.name);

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
        select: { id: true, email: true, name: true, role: true, emailVerified: true, plan: true, planExpiresAt: true, createdAt: true },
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
        // Same admin rule as the signed-in user's badge: role in the database or a verified ADMIN_EMAILS address
        .map(({ emailVerified, ...u }) => ({ ...u, role: effectiveRole({ ...u, emailVerified }), ...summarize(u.id) }))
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
        promptType: true,
        promptTypeSimilarity: true,
        promptTypeRouted: true,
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
        // The pgvector prompt type; routed = its models chose the answer
        promptType: l.promptType,
        promptTypeSimilarity: l.promptTypeSimilarity,
        promptTypeRouted: l.promptTypeRouted,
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

  async wallet() {
    const key = process.env.OPENROUTER_MANAGEMENT_KEY || process.env.OPENROUTER_API_KEY;
    const baseUrl = (process.env.OPENROUTER_BASE_URL || 'https://openrouter.ai/api/v1').replace(/\/$/, '');

    if (!key) {
      return {
        configured: false,
        balance: null,
        totalCredits: null,
        totalUsage: null,
        limit: null,
        limitRemaining: null,
        isFreeTier: false,
        keyLabel: null,
        error: 'OPENROUTER_API_KEY is not configured',
        updatedAt: new Date().toISOString(),
      };
    }

    let balance: number | null = null;
    let totalCredits: number | null = null;
    let totalUsage: number | null = null;
    let limit: number | null = null;
    let limitRemaining: number | null = null;
    let isFreeTier = false;
    let keyLabel: string | null = null;
    let usageDaily: number | null = null;
    let usageWeekly: number | null = null;
    let usageMonthly: number | null = null;

    // 1. Query OpenRouter /credits
    try {
      const res = await fetch(`${baseUrl}/credits`, {
        headers: { Authorization: `Bearer ${key}` },
        cache: 'no-store',
      });
      if (res.ok) {
        const body = (await res.json()) as { data?: { total_credits?: number; total_usage?: number } };
        if (body.data) {
          totalCredits = typeof body.data.total_credits === 'number' ? body.data.total_credits : null;
          totalUsage = typeof body.data.total_usage === 'number' ? body.data.total_usage : null;
          if (totalCredits !== null && totalUsage !== null) {
            balance = Math.max(0, totalCredits - totalUsage);
          }
        }
      }
    } catch {
      // quiet fallback
    }

    // 2. Query OpenRouter /key
    try {
      const keyRes = await fetch(`${baseUrl}/key`, {
        headers: { Authorization: `Bearer ${key}` },
        cache: 'no-store',
      });
      if (keyRes.ok) {
        const body = (await keyRes.json()) as {
          data?: {
            name?: string;
            label?: string;
            limit?: number | null;
            limit_remaining?: number | null;
            is_free_tier?: boolean;
            usage?: number;
            usage_daily?: number;
            usage_weekly?: number;
            usage_monthly?: number;
          };
        };
        if (body.data) {
          keyLabel = body.data.name || body.data.label || null;
          limit = typeof body.data.limit === 'number' ? body.data.limit : null;
          limitRemaining = typeof body.data.limit_remaining === 'number' ? body.data.limit_remaining : null;
          isFreeTier = Boolean(body.data.is_free_tier);
          if (typeof body.data.usage === 'number' && totalUsage === null) {
            totalUsage = body.data.usage;
          }
          usageDaily = typeof body.data.usage_daily === 'number' ? body.data.usage_daily : null;
          usageWeekly = typeof body.data.usage_weekly === 'number' ? body.data.usage_weekly : null;
          usageMonthly = typeof body.data.usage_monthly === 'number' ? body.data.usage_monthly : null;

          if (balance === null && limitRemaining !== null) {
            balance = limitRemaining;
          }
        }
      }
    } catch {
      // quiet fallback
    }

    if (balance === null && totalCredits !== null && totalUsage !== null) {
      balance = Math.max(0, totalCredits - totalUsage);
    }

    let dbTotalUsage = 0;
    let dbTotalRequests = 0;
    try {
      const [agg, count] = await Promise.all([
        this.prisma.llmRequestLog.aggregate({
          _sum: { actualCostUsd: true },
        }),
        this.prisma.llmRequestLog.count(),
      ]);
      dbTotalUsage = Number((agg._sum.actualCostUsd ?? 0).toFixed(4));
      dbTotalRequests = count;
    } catch {
      // quiet fallback
    }

    return {
      configured: true,
      balance,
      totalCredits,
      totalUsage,
      limit,
      limitRemaining,
      usageDaily,
      usageWeekly,
      usageMonthly,
      isFreeTier,
      keyLabel,
      dbTotalUsage,
      dbTotalRequests,
      updatedAt: new Date().toISOString(),
    };
  }

  /** Records an OpenRouter credit purchase, copied from OpenRouter's Credits page. */
  async addRecharge(input: { amountUsd: number; paidAt: Date; reference?: string; note?: string }, adminId?: string) {
    return await this.prisma.walletRecharge.create({
      data: {
        amountUsd: Number(input.amountUsd.toFixed(2)),
        paidAt: input.paidAt,
        reference: input.reference?.trim() || null,
        note: input.note?.trim() || null,
        createdBy: adminId ?? null,
      },
    });
  }

  async removeRecharge(id: string) {
    const { count } = await this.prisma.walletRecharge.deleteMany({ where: { id } });
    if (!count) throw new NotFoundException('Recharge not found');
    return { deleted: true };
  }

  // Before the wallet_recharges migration has run, the table is missing: show none instead of failing
  private async rechargesBefore(before: Date | undefined, search: string | undefined, limit: number) {
    try {
      return await this.prisma.walletRecharge.findMany({
        where: {
          ...(before ? { paidAt: { lt: before } } : {}),
          ...(search
            ? { OR: [{ reference: { contains: search, mode: 'insensitive' } }, { note: { contains: search, mode: 'insensitive' } }] }
            : {}),
        },
        orderBy: { paidAt: 'desc' },
        take: limit,
      });
    } catch (err) {
      this.logger.warn(`Could not load wallet recharges: ${(err as Error).message}`);
      return [];
    }
  }

  private async rechargeTotals() {
    try {
      const all = await this.prisma.walletRecharge.aggregate({ _sum: { amountUsd: true }, _count: { _all: true } });
      return { allTimeUsd: Number((all._sum.amountUsd ?? 0).toFixed(2)), allTimeCount: all._count._all };
    } catch {
      return { allTimeUsd: 0, allTimeCount: 0 };
    }
  }

  async transactions(filter: {
    days: number;
    type: 'all' | 'credit' | 'debit';
    search?: string;
    limit: number;
    before?: Date;
  }) {
    const since = new Date(Date.now() - filter.days * DAY_MS);
    const searchTerm = filter.search?.trim();

    type CreditItem = {
      id: string;
      type: 'credit';
      category: string;
      amountUsd: number;
      rawAmount: number;
      currency: string;
      date: string;
      status: string;
      description: string;
      referenceId: string;
      user: { id: string; email: string; name: string | null } | null;
      details: Record<string, unknown>;
    };

    let creditItems: CreditItem[] = [];
    if (filter.type === 'all' || filter.type === 'credit') {
      const paymentWhere: Prisma.PaymentWhereInput = {
        status: 'paid',
        paidAt: { gte: since, ...(filter.before ? { lt: filter.before } : {}) },
      };
      if (searchTerm) {
        paymentWhere.OR = [
          { orderId: { contains: searchTerm, mode: 'insensitive' } },
          { paymentId: { contains: searchTerm, mode: 'insensitive' } },
          { user: { email: { contains: searchTerm, mode: 'insensitive' } } },
          { user: { name: { contains: searchTerm, mode: 'insensitive' } } },
        ];
      }
      const payments = await this.prisma.payment.findMany({
        where: paymentWhere,
        orderBy: { paidAt: 'desc' },
        take: filter.limit,
        include: {
          user: { select: { id: true, email: true, name: true } },
        },
      });

      creditItems = payments.map((p) => {
        const rawAmount = p.amount / 100;
        const amountUsd = p.currency === 'INR' ? rawAmount / 85 : rawAmount;
        return {
          id: p.id,
          type: 'credit' as const,
          category: 'subscription_payment',
          amountUsd: Number(amountUsd.toFixed(4)),
          rawAmount,
          currency: p.currency,
          date: (p.paidAt || p.createdAt).toISOString(),
          status: 'completed',
          description: `Pro Plan subscription (${p.periodDays} days)`,
          referenceId: p.paymentId || p.orderId,
          user: p.user ? { id: p.user.id, email: p.user.email, name: p.user.name } : null,
          details: {
            orderId: p.orderId,
            paymentId: p.paymentId,
            plan: p.plan,
            periodDays: p.periodDays,
          },
        };
      });

      // OpenRouter recharges: entered by an admin from OpenRouter's Credits page, since its API
      // gives only the all-time total bought (GET /credits), never each top-up's date or amount.
      // All of them whatever the period chosen: there are few, and the full history is wanted.
      const recharges = await this.rechargesBefore(filter.before, searchTerm, filter.limit);
      creditItems.push(
        ...recharges.map((r) => ({
          id: r.id,
          type: 'credit' as const,
          category: 'wallet_recharge',
          amountUsd: r.amountUsd,
          rawAmount: r.amountUsd,
          currency: 'USD',
          date: r.paidAt.toISOString(),
          status: 'completed',
          description: `OpenRouter credits ($${r.amountUsd.toFixed(2)})${r.note ? ` · ${r.note}` : ''}`,
          referenceId: r.reference ?? '',
          user: null,
          details: { provider: 'OpenRouter', note: r.note ?? undefined },
        })),
      );
    }

    type DebitItem = {
      id: string;
      type: 'debit';
      category: string;
      amountUsd: number;
      rawAmount: number;
      currency: string;
      date: string;
      status: string;
      description: string;
      referenceId: string;
      user: { id: string; email: string; name: string | null } | null;
      details: Record<string, unknown>;
    };

    let debitItems: DebitItem[] = [];
    if (filter.type === 'all' || filter.type === 'debit') {
      const logWhere: Prisma.LlmRequestLogWhereInput = {
        createdAt: { gte: since, ...(filter.before ? { lt: filter.before } : {}) },
        OR: [
          { actualCostUsd: { gt: 0 } },
          { estCostUsd: { gt: 0 } },
        ],
      };
      if (searchTerm) {
        logWhere.AND = [
          {
            OR: [
              { selectedModel: { contains: searchTerm, mode: 'insensitive' } },
              { finalModel: { contains: searchTerm, mode: 'insensitive' } },
              { requestId: { contains: searchTerm, mode: 'insensitive' } },
            ],
          },
        ];
      }
      const logs = await this.prisma.llmRequestLog.findMany({
        where: logWhere,
        orderBy: { createdAt: 'desc' },
        take: filter.limit,
        select: {
          id: true,
          requestId: true,
          createdAt: true,
          userId: true,
          selectedModel: true,
          finalModel: true,
          actualCostUsd: true,
          estCostUsd: true,
          actualInputTokens: true,
          actualOutputTokens: true,
          latencyMs: true,
          taskType: true,
          status: true,
          errorKind: true,
          conversationId: true,
        },
      });

      const userIds = [...new Set(logs.map((l) => l.userId).filter((id): id is string => !!id))];
      const users = userIds.length
        ? await this.prisma.user.findMany({ where: { id: { in: userIds } }, select: { id: true, email: true, name: true } })
        : [];
      const userById = new Map(users.map((u) => [u.id, u]));
      const prompts = await this.promptsFor(logs);

      debitItems = logs.map((l) => {
        const cost = l.actualCostUsd !== null && l.actualCostUsd !== undefined ? l.actualCostUsd : l.estCostUsd;
        const model = modelOf(l);
        return {
          id: l.id,
          type: 'debit' as const,
          category: 'ai_inference',
          amountUsd: Number(cost.toFixed(6)),
          rawAmount: Number(cost.toFixed(6)),
          currency: 'USD',
          date: l.createdAt.toISOString(),
          status: l.status,
          description: `AI Prompt · ${shortModel(model)}`,
          referenceId: l.requestId,
          user: l.userId ? (userById.get(l.userId) ?? { id: l.userId, email: '(deleted user)', name: null }) : null,
          details: {
            model,
            taskType: l.taskType,
            inputTokens: l.actualInputTokens,
            outputTokens: l.actualOutputTokens,
            latencyMs: l.latencyMs,
            errorKind: l.errorKind,
            prompt: prompts.get(l.id) ?? null,
          },
        };
      });
    }

    const allItems = [...creditItems, ...debitItems]
      .sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime())
      .slice(0, filter.limit);

    const [paidSums, usageSums, walletInfo, rechargeTotals] = await Promise.all([
      this.prisma.payment.aggregate({
        where: { status: 'paid', paidAt: { gte: since } },
        _sum: { amount: true },
        _count: { _all: true },
      }),
      this.prisma.llmRequestLog.aggregate({
        where: { createdAt: { gte: since } },
        _sum: { actualCostUsd: true },
        _count: { _all: true },
      }),
      this.wallet().catch(() => null),
      this.rechargeTotals(),
    ]);

    // Live OpenRouter numbers only; null when OpenRouter couldn't be reached (never made-up values)
    const walletCredits = walletInfo?.totalCredits ?? null;
    const walletUsage = walletInfo?.totalUsage ?? null;
    const walletBalance = walletInfo?.balance ?? (walletCredits !== null && walletUsage !== null ? walletCredits - walletUsage : null);

    const periodPaidUsd = (paidSums._sum.amount ?? 0) / 100 / 85;
    const totalCreditsUsd = periodPaidUsd + (walletCredits ?? 0);
    const totalDebitsUsd = usageSums._sum.actualCostUsd ?? 0;

    return {
      transactions: allItems,
      summary: {
        totalCreditsUsd: Number(totalCreditsUsd.toFixed(2)),
        totalDebitsUsd: Number(totalDebitsUsd.toFixed(4)),
        netFlowUsd: Number((totalCreditsUsd - totalDebitsUsd).toFixed(2)),
        creditsCount: paidSums._count._all + rechargeTotals.allTimeCount,
        debitsCount: usageSums._count._all,
        // Recharges entered by admins, all time: compared with OpenRouter's own total bought
        recordedRechargesUsd: rechargeTotals.allTimeUsd,
        recordedRechargesCount: rechargeTotals.allTimeCount,
        // Live OpenRouter wallet metrics (null when unavailable)
        openRouterTotalCredits: walletCredits,
        openRouterTotalUsage: walletUsage === null ? null : Number(walletUsage.toFixed(4)),
        openRouterBalance: walletBalance === null ? null : Number(walletBalance.toFixed(4)),
        openRouterUsageMonthly: walletInfo?.usageMonthly ?? 0,
        openRouterUsageWeekly: walletInfo?.usageWeekly ?? 0,
        openRouterUsageDaily: walletInfo?.usageDaily ?? 0,
      },
      nextBefore: allItems.length === filter.limit ? allItems[allItems.length - 1].date : null,
    };
  }

  async requestDetails(id: string) {
    const log = await this.prisma.llmRequestLog.findFirst({
      where: {
        OR: [{ id }, { requestId: id }],
      },
    });
    if (!log) return null;

    let user: { id: string; email: string; name: string | null } | null = null;
    if (log.userId) {
      user = await this.prisma.user.findUnique({
        where: { id: log.userId },
        select: { id: true, email: true, name: true },
      });
    }

    const prompts = await this.promptsFor([log]);
    const model = modelOf(log);
    const costUsd = log.actualCostUsd !== null && log.actualCostUsd !== undefined ? log.actualCostUsd : log.estCostUsd;
    const inputTokens = log.actualInputTokens ?? log.estInputTokens;
    const outputTokens = log.actualOutputTokens ?? log.estOutputTokens;

    return {
      id: log.id,
      requestId: log.requestId,
      createdAt: log.createdAt.toISOString(),
      user,
      tier: log.userTier,
      model,
      selectedModel: log.selectedModel,
      finalModel: log.finalModel,
      costUsd,
      actualCostUsd: log.actualCostUsd,
      estCostUsd: log.estCostUsd,
      inputTokens,
      outputTokens,
      actualInputTokens: log.actualInputTokens,
      actualOutputTokens: log.actualOutputTokens,
      estInputTokens: log.estInputTokens,
      estOutputTokens: log.estOutputTokens,
      taskType: log.taskType,
      complexity: log.complexity,
      promptType: log.promptType,
      promptTypeSimilarity: log.promptTypeSimilarity,
      promptTypeRouted: log.promptTypeRouted,
      classificationMethod: log.classificationMethod,
      candidateModels: log.candidateModels,
      selectionReason: log.selectionReason,
      withinPolicy: log.withinPolicy,
      latencyMs: log.latencyMs,
      retryCount: log.retryCount,
      fallbackCount: log.fallbackCount,
      status: log.status,
      errorKind: log.errorKind,
      prompt: prompts.get(log.id) ?? null,
    };
  }
}
