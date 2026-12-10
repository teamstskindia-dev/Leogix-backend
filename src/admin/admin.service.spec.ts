import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { AdminService } from './admin.service.js';
import { AdminGuard, effectiveRole, isAdminEmail } from '../auth/admin.js';

describe('admin role', () => {
  const original = process.env.ADMIN_EMAILS;
  afterEach(() => {
    if (original === undefined) delete process.env.ADMIN_EMAILS;
    else process.env.ADMIN_EMAILS = original;
  });

  it('makes an ADMIN_EMAILS address an admin once it is verified', () => {
    process.env.ADMIN_EMAILS = 'team@example.com';
    expect(isAdminEmail(' Team@Example.com ')).toBe(true);
    expect(effectiveRole({ email: 'team@example.com', role: 'user', emailVerified: true })).toBe('admin');
    expect(effectiveRole({ email: 'team@example.com', role: 'user', emailVerified: false })).toBe('user');
    expect(effectiveRole({ email: 'someone@example.com', role: 'user', emailVerified: true })).toBe('user');
  });

  it('has no built-in admin when ADMIN_EMAILS is not set', () => {
    delete process.env.ADMIN_EMAILS;
    expect(isAdminEmail('teams.tskindia@gmail.com')).toBe(false);
    expect(effectiveRole({ email: 'teams.tskindia@gmail.com', role: 'user', emailVerified: true })).toBe('user');
  });

  it('uses ADMIN_EMAILS when set, and keeps admins set in the database', () => {
    process.env.ADMIN_EMAILS = 'a@x.com, b@x.com';
    expect(isAdminEmail('b@x.com')).toBe(true);
    expect(isAdminEmail('teams.tskindia@gmail.com')).toBe(false);
    expect(effectiveRole({ email: 'z@x.com', role: 'admin', emailVerified: false })).toBe('admin');
  });

  it('guard lets only admins through', () => {
    const ctx = (role?: string) => ({ switchToHttp: () => ({ getRequest: () => ({ user: role ? { role } : undefined }) }) }) as any;
    const guard = new AdminGuard();
    expect(guard.canActivate(ctx('admin'))).toBe(true);
    expect(() => guard.canActivate(ctx('user'))).toThrow(ForbiddenException);
    expect(() => guard.canActivate(ctx())).toThrow(ForbiddenException);
  });
});

describe('AdminService wallet recharges', () => {
  const originalKeys = { api: process.env.OPENROUTER_API_KEY, mgmt: process.env.OPENROUTER_MANAGEMENT_KEY };
  beforeEach(() => {
    // No OpenRouter key: wallet() answers "not configured" without calling the network
    delete process.env.OPENROUTER_API_KEY;
    delete process.env.OPENROUTER_MANAGEMENT_KEY;
  });
  afterEach(() => {
    for (const [name, value] of [['OPENROUTER_API_KEY', originalKeys.api], ['OPENROUTER_MANAGEMENT_KEY', originalKeys.mgmt]] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  const makePrisma = (walletRecharge: Record<string, unknown>) => ({
    payment: { findMany: vi.fn(async () => []), aggregate: vi.fn(async () => ({ _sum: { amount: 0 }, _count: { _all: 0 } })) },
    llmRequestLog: { findMany: vi.fn(async () => []), aggregate: vi.fn(async () => ({ _sum: { actualCostUsd: 0 }, _count: { _all: 0 } })) },
    user: { findMany: vi.fn(async () => []) },
    walletRecharge,
  });

  it('lists recharges with the real dates an admin entered, and never invents any', async () => {
    const recharges = [
      { id: 'r2', amountUsd: 10, paidAt: new Date('2026-11-13T09:15:00Z'), reference: 'INV-2', note: null },
      { id: 'r1', amountUsd: 10, paidAt: new Date('2026-10-12T10:40:00Z'), reference: null, note: 'first top-up' },
    ];
    const findMany = vi.fn(async (_args: unknown) => recharges);
    const prisma = makePrisma({ findMany, aggregate: vi.fn(async () => ({ _sum: { amountUsd: 20 }, _count: { _all: 2 } })) });
    // A short period still lists every recharge: the full history is always shown
    const res = await new AdminService(prisma as any).transactions({ days: 7, type: 'credit', limit: 50 });
    expect((findMany.mock.calls[0][0] as { where: { paidAt?: unknown } }).where.paidAt).toBeUndefined();
    expect(res.transactions.map((t) => [t.category, t.date, t.amountUsd])).toEqual([
      ['wallet_recharge', '2026-11-13T09:15:00.000Z', 10],
      ['wallet_recharge', '2026-10-12T10:40:00.000Z', 10],
    ]);
    expect(res.transactions.some((t) => t.referenceId.startsWith('OR-TOPUP'))).toBe(false);
    expect(res.summary).toMatchObject({ creditsCount: 2, recordedRechargesUsd: 20, recordedRechargesCount: 2 });
    // OpenRouter unreachable: no made-up wallet numbers
    expect(res.summary).toMatchObject({ openRouterTotalCredits: null, openRouterTotalUsage: null, openRouterBalance: null });
  });

  it('shows no recharges (instead of failing) before the wallet_recharges migration has run', async () => {
    const missing = vi.fn(async () => {
      throw new Error('The table `public.wallet_recharges` does not exist in the current database.');
    });
    const prisma = makePrisma({ findMany: missing, aggregate: missing });
    const res = await new AdminService(prisma as any).transactions({ days: 30, type: 'all', limit: 50 });
    expect(res.transactions).toEqual([]);
    expect(res.summary).toMatchObject({ creditsCount: 0, recordedRechargesUsd: 0 });
  });

  it('adds a recharge rounded to cents with the admin who entered it, and 404s a missing one on delete', async () => {
    const create = vi.fn(async ({ data }) => ({ id: 'r', ...data }));
    const deleteMany = vi.fn().mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 });
    const svc = new AdminService({ walletRecharge: { create, deleteMany } } as any);
    await svc.addRecharge({ amountUsd: 10.004, paidAt: new Date('2026-11-13T09:15:00Z'), reference: '  INV-2 ', note: '' }, 'admin-1');
    expect(create.mock.calls[0][0].data).toEqual({ amountUsd: 10, paidAt: new Date('2026-11-13T09:15:00Z'), reference: 'INV-2', note: null, createdBy: 'admin-1' });
    expect(await svc.removeRecharge('r')).toEqual({ deleted: true });
    await expect(svc.removeRecharge('nope')).rejects.toBeInstanceOf(NotFoundException);
  });
});

describe('AdminService', () => {
  const t = (iso: string) => new Date(iso);

  it('totals spend per user and per model, guests separately', async () => {
    const prisma = {
      llmRequestLog: {
        groupBy: vi.fn(async ({ by }: { by: string[] }) =>
          by.length === 1
            ? [{ userId: 'u1', _max: { createdAt: t('2026-10-20T10:00:00Z') } }]
            : [
                { userId: 'u1', finalModel: 'm/a', selectedModel: 'm/a', _count: { _all: 3 }, _sum: { actualCostUsd: 0.03, actualInputTokens: 300, actualOutputTokens: 600 } },
                { userId: 'u1', finalModel: null, selectedModel: 'm/b', _count: { _all: 1 }, _sum: { actualCostUsd: null, actualInputTokens: null, actualOutputTokens: null } },
                { userId: null, finalModel: 'm/b', selectedModel: 'm/b', _count: { _all: 2 }, _sum: { actualCostUsd: 0.002, actualInputTokens: 20, actualOutputTokens: 40 } },
              ],
        ),
      },
      user: {
        findMany: vi.fn().mockResolvedValue([
          { id: 'u2', email: 'idle@x.com', name: null, role: 'user', plan: 'free', planExpiresAt: null, createdAt: t('2026-10-01T00:00:00Z') },
          { id: 'u1', email: 'asha@x.com', name: 'Asha', role: 'user', plan: 'pro', planExpiresAt: null, createdAt: t('2026-09-01T00:00:00Z') },
        ]),
      },
    };
    const res = await new AdminService(prisma as any).overview(30);

    expect(res.totals).toMatchObject({ requests: 6, users: 2, activeUsers: 1, inputTokens: 320 });
    expect(res.totals.costUsd).toBeCloseTo(0.032);
    expect(res.users.map((u) => u.email)).toEqual(['asha@x.com', 'idle@x.com']);
    expect(res.users[0]).toMatchObject({ requests: 4, models: [{ model: 'm/a', requests: 3 }, { model: 'm/b', requests: 1 }] });
    expect(res.users[1]).toMatchObject({ requests: 0, costUsd: 0, models: [], lastActiveAt: null });
    expect(res.guests).toMatchObject({ requests: 2, costUsd: 0.002 });
    expect(res.byModel.map((m) => [m.model, m.requests])).toEqual([['m/a', 3], ['m/b', 3]]);
  });

  it('marks ADMIN_EMAILS accounts as admin in the users list, like the signed-in badge', async () => {
    const original = process.env.ADMIN_EMAILS;
    process.env.ADMIN_EMAILS = 'team@x.com';
    try {
      const row = (id: string, email: string, role: string, emailVerified: boolean) => ({
        id, email, name: null, role, emailVerified, plan: 'free', planExpiresAt: null, createdAt: t('2026-10-01T00:00:00Z'),
      });
      const prisma = {
        llmRequestLog: { groupBy: vi.fn().mockResolvedValue([]) },
        user: {
          findMany: vi.fn().mockResolvedValue([
            row('u1', 'team@x.com', 'user', true),
            row('u2', 'team@x.com', 'user', false),
            row('u3', 'db-admin@x.com', 'admin', false),
            row('u4', 'someone@x.com', 'user', true),
          ]),
        },
      };
      const res = await new AdminService(prisma as any).overview(30);
      const roles = Object.fromEntries(res.users.map((u) => [u.id, u.role]));

      expect(roles).toEqual({ u1: 'admin', u2: 'user', u3: 'admin', u4: 'user' });
      expect(res.users[0]).not.toHaveProperty('emailVerified');
    } finally {
      if (original === undefined) delete process.env.ADMIN_EMAILS;
      else process.env.ADMIN_EMAILS = original;
    }
  });

  it('pairs each request with the prompt it answered', async () => {
    const log = (id: string, createdAt: string, conversationId: string | null, userId: string | null) => ({
      id, createdAt: t(createdAt), userId, conversationId, userTier: 'free', taskType: 'chat', complexity: 'low',
      selectedModel: 'm/a', finalModel: 'm/a', status: 'success', errorKind: null,
      actualInputTokens: 10, actualOutputTokens: 20, actualCostUsd: 0.001, estCostUsd: 0.001, latencyMs: 900,
    });
    const prisma = {
      llmRequestLog: {
        findMany: vi.fn().mockResolvedValue([
          log('r2', '2026-10-20T10:05:10Z', 'c1', 'u1'),
          log('r1', '2026-10-20T10:00:10Z', 'c1', 'u1'),
          log('r0', '2026-10-20T09:00:00Z', null, null),
        ]),
      },
      user: { findMany: vi.fn().mockResolvedValue([{ id: 'u1', email: 'asha@x.com', name: 'Asha' }]) },
      message: {
        findMany: vi.fn().mockResolvedValue([
          { conversationId: 'c1', content: 'first question', createdAt: t('2026-10-20T10:00:00Z'), _count: { attachments: 0 } },
          { conversationId: 'c1', content: '', createdAt: t('2026-10-20T10:05:00Z'), _count: { attachments: 2 } },
        ]),
      },
    };
    const res = await new AdminService(prisma as any).requests({ days: 30, limit: 3 });

    expect(res.requests.map((r) => r.prompt)).toEqual(['(file only) [2 file(s) attached]', 'first question', null]);
    expect(res.requests[0].user).toEqual({ id: 'u1', email: 'asha@x.com', name: 'Asha' });
    expect(res.requests[2].user).toBeNull();
    expect(res.nextBefore).toBe('2026-10-20T09:00:00.000Z');
  });

  it('filters guests and pages with a cursor', async () => {
    const findMany = vi.fn().mockResolvedValue([]);
    const prisma = { llmRequestLog: { findMany }, user: { findMany: vi.fn() }, message: { findMany: vi.fn() } };
    const before = t('2026-10-20T00:00:00Z');
    const res = await new AdminService(prisma as any).requests({ days: 7, userId: 'guest', limit: 50, before });

    expect(findMany.mock.calls[0][0].where).toMatchObject({ userId: null, createdAt: { lt: before } });
    expect(findMany.mock.calls[0][0].take).toBe(50);
    expect(res).toEqual({ requests: [], nextBefore: null });
  });

  it('lists generated media items and calculates stats across all users', async () => {
    const prisma = {
      attachment: {
        count: vi
          .fn()
          .mockResolvedValueOnce(5) // total
          .mockResolvedValueOnce(1) // gifs
          .mockResolvedValueOnce(2) // videos
          .mockResolvedValueOnce(2), // images
        groupBy: vi.fn().mockResolvedValue([{ userId: 'u1' }, { userId: 'u2' }]),
        findMany: vi.fn().mockResolvedValue([
          {
            id: 'm1',
            name: 'leo-image-1.png',
            kind: 'image',
            mimeType: 'image/png',
            size: 10240,
            createdAt: t('2026-10-20T10:00:00Z'),
            extractedText: 'a flying cat',
            user: { id: 'u1', email: 'u1@example.com', name: 'User 1', avatarUrl: null },
            message: { conversationId: 'c1', conversation: { title: 'Cat Project' } },
          },
          {
            id: 'm2',
            name: 'leo-video-2.mp4',
            kind: 'video',
            mimeType: 'video/mp4',
            size: 512000,
            createdAt: t('2026-10-20T09:00:00Z'),
            extractedText: 'a dancing robot',
            user: { id: 'u2', email: 'u2@example.com', name: 'User 2', avatarUrl: null },
            message: { conversationId: 'c2', conversation: { title: 'Robot Video' } },
          },
        ]),
      },
    };

    const res = await new AdminService(prisma as any).media({ days: 30, limit: 10 });
    expect(res.stats).toEqual({
      total: 5,
      images: 2,
      videos: 2,
      gifs: 1,
      creators: 2,
    });
    expect(res.items.length).toBe(2);
    expect(res.items[0]).toMatchObject({
      id: 'm1',
      kind: 'image',
      prompt: 'a flying cat',
      user: { id: 'u1', email: 'u1@example.com' },
      conversationTitle: 'Cat Project',
    });
    expect(res.items[1]).toMatchObject({
      id: 'm2',
      kind: 'video',
      prompt: 'a dancing robot',
      user: { id: 'u2', email: 'u2@example.com' },
      conversationTitle: 'Robot Video',
    });
  });
});
