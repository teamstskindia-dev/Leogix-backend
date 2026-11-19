import { ForbiddenException } from '@nestjs/common';
import { AdminService } from './admin.service.js';
import { AdminGuard, effectiveRole, isAdminEmail } from '../auth/admin.js';

describe('admin role', () => {
  const original = process.env.ADMIN_EMAILS;
  afterEach(() => {
    if (original === undefined) delete process.env.ADMIN_EMAILS;
    else process.env.ADMIN_EMAILS = original;
  });

  it('makes the team email an admin once it is verified', () => {
    delete process.env.ADMIN_EMAILS;
    expect(isAdminEmail(' Teams.TSKIndia@gmail.com ')).toBe(true);
    expect(effectiveRole({ email: 'teams.tskindia@gmail.com', role: 'user', emailVerified: true })).toBe('admin');
    expect(effectiveRole({ email: 'teams.tskindia@gmail.com', role: 'user', emailVerified: false })).toBe('user');
    expect(effectiveRole({ email: 'someone@example.com', role: 'user', emailVerified: true })).toBe('user');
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
