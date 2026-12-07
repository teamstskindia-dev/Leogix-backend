import { QuotaExceededException, QuotaService } from './quota.service.js';

function makeService(env: Record<string, string> = {}, monthSpend: number | ((args: any) => number) = 0) {
  const counters = new Map<string, number>();
  const prisma = {
    usageCounter: {
      findUnique: vi.fn(async ({ where }: any) => (counters.has(where.key) ? { count: counters.get(where.key) } : null)),
      upsert: vi.fn(async ({ where }: any) => {
        counters.set(where.key, (counters.get(where.key) ?? 0) + 1);
        return { key: where.key, count: counters.get(where.key) };
      }),
      updateMany: vi.fn(async ({ where }: any) => {
        if ((counters.get(where.key) ?? 0) > 0) counters.set(where.key, counters.get(where.key)! - 1);
      }),
      deleteMany: vi.fn(),
    },
    llmRequestLog: {
      aggregate: vi.fn(async (_args: any) => ({ _sum: { actualCostUsd: typeof monthSpend === 'function' ? monthSpend(_args) : monthSpend } })),
    },
  };
  const config = { get: (k: string) => ({ JWT_SECRET: 's'.repeat(40), ...env })[k] };
  const service = new QuotaService(prisma as any, config as any);
  service.now = () => new Date('2026-10-10T10:00:00Z'); // 15:30 IST
  return { service, prisma, counters };
}

const guest = { tier: 'guest' as const, ip: '203.0.113.7' };

describe('QuotaService', () => {
  it('lets guests send up to the daily limit, then blocks with a login prompt', async () => {
    const { service } = makeService({ QUOTA_GUEST_DAILY_MESSAGES: '2' });
    await service.check(guest);
    await service.consume(guest);
    await service.check(guest);
    await service.consume(guest);
    const err = await service.check(guest).catch((e) => e);
    expect(err).toBeInstanceOf(QuotaExceededException);
    expect(err.getStatus()).toBe(429);
    expect(err.getResponse()).toMatchObject({ code: 'quota_exceeded', scope: 'guest', limit: 2 });
    expect(err.getResponse().message).toMatch(/Log in/);
  });

  it('counts guests by a salted hash of the IP, never the raw IP', async () => {
    const { service, counters } = makeService();
    await service.consume(guest);
    const [key] = [...counters.keys()];
    expect(key).not.toContain('203.0.113.7');
    expect(key).toMatch(/^guest:[0-9a-f]{32}:2026-10-10$/);
  });

  it('keeps separate counters per user and per day', async () => {
    const { service, counters } = makeService();
    await service.consume({ tier: 'free', userId: 'u1' });
    await service.consume({ tier: 'free', userId: 'u2' });
    service.now = () => new Date('2026-10-10T19:00:00Z'); // after midnight IST
    await service.consume({ tier: 'free', userId: 'u1' });
    expect([...counters.keys()].sort()).toEqual(['user:u1:2026-10-10', 'user:u1:2026-10-11', 'user:u2:2026-10-10']);
  });

  it('treats a limit of 0 as unlimited', async () => {
    const { service } = makeService({ QUOTA_FREE_DAILY_MESSAGES: '0' });
    for (let i = 0; i < 50; i++) await service.consume({ tier: 'free', userId: 'u1' });
    await expect(service.check({ tier: 'free', userId: 'u1' })).resolves.toEqual({ routingTier: 'free' });
  });

  it('routes Pro users over their monthly budget to economy models instead of blocking', async () => {
    const over = makeService({ QUOTA_PRO_MONTHLY_BUDGET_USD: '5' }, 5.2);
    const decision = await over.service.check({ tier: 'pro', userId: 'p1' });
    expect(decision.routingTier).toBe('guest');
    expect(decision.notice).toMatch(/allowance/);

    const under = makeService({ QUOTA_PRO_MONTHLY_BUDGET_USD: '5' }, 1);
    expect((await under.service.check({ tier: 'pro', userId: 'p1' })).routingTier).toBe('pro');
  });

  it('reports usage and the next reset at local midnight', async () => {
    const { service } = makeService({ QUOTA_FREE_DAILY_MESSAGES: '30' });
    await service.consume({ tier: 'free', userId: 'u1' });
    const usage = await service.usage({ tier: 'free', userId: 'u1' });
    expect(usage.daily).toEqual({ used: 1, limit: 30, remaining: 29 });
    expect(usage.resetsAt).toBe('2026-10-10T18:30:00.000Z'); // 00:00 IST
  });
});

describe('QuotaService reset time', () => {
  it.each(['2026-10-10T10:00:00Z', '2026-10-10T10:17:43.512Z', '2026-10-10T18:29:59Z'])(
    'resets exactly at midnight IST from %s',
    (now) => {
      const { service } = makeService();
      service.now = () => new Date(now);
      expect(service.nextResetIso()).toBe('2026-10-10T18:30:00.000Z');
    },
  );
});

describe('unlimited accounts (QUOTA_UNLIMITED_EMAILS)', () => {
  const limitedFree = { QUOTA_FREE_DAILY_MESSAGES: '1', QUOTA_FREE_DAILY_IMAGES: '1', QUOTA_FREE_DAILY_VIDEOS: '1', QUOTA_FREE_DAILY_SEARCHES: '1' };

  it('are never stopped by the daily message, search, image or video limits', async () => {
    const { service } = makeService(limitedFree);
    const vip = { tier: 'pro' as const, userId: 'u-vip', unlimited: true };
    for (let i = 0; i < 5; i++) {
      await expect(service.check(vip)).resolves.toEqual({ routingTier: 'pro' });
      await service.consume(vip);
      expect(await service.canSearch(vip)).toBe(true);
      await service.consumeSearch(vip);
      await expect(service.reserveMedia(vip, 'image')).resolves.toBeTruthy();
      await expect(service.reserveMedia(vip, 'video')).resolves.toBeTruthy();
      await expect(service.useHelper(vip, 'voice')).resolves.toBeUndefined();
    }
  });

  it('are never moved to the standard models by the Pro monthly budget', async () => {
    const { service } = makeService({ QUOTA_PRO_MONTHLY_BUDGET_USD: '5' }, 50);
    expect(await service.check({ tier: 'pro', userId: 'u-vip', unlimited: true })).toEqual({ routingTier: 'pro' });
    expect((await service.check({ tier: 'pro', userId: 'u-pro' })).routingTier).toBe('guest');
  });

  it('show no limits in the app, and other users keep theirs', async () => {
    const { service } = makeService(limitedFree);
    const usage: any = await service.usage({ tier: 'pro', userId: 'u-vip', unlimited: true });
    expect(usage).toMatchObject({ unlimited: true, daily: { limit: null }, images: { limit: 0 }, videos: { limit: 0 } });
    const free = { tier: 'free' as const, userId: 'u-free' };
    await service.consume(free);
    await expect(service.check(free)).rejects.toBeInstanceOf(QuotaExceededException);
  });
});

describe('image and video allowance (reserveMedia)', () => {
  const free = { tier: 'free' as const, userId: 'u1' };

  it('requests sent at the same moment cannot all pass the daily limit', async () => {
    const { service, counters } = makeService({ QUOTA_FREE_DAILY_VIDEOS: '1' });
    const results = await Promise.allSettled([1, 2, 3].map(() => service.reserveMedia(free, 'video')));
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const err = (results.find((r) => r.status === 'rejected') as PromiseRejectedResult).reason;
    expect(err.getResponse()).toMatchObject({ code: 'video_quota_exceeded', limit: 1 });
    expect(counters.get('video:user:u1:2026-10-10')).toBe(1);
  });

  it('a clip that fails after midnight is given back to the day it was counted on', async () => {
    const { service, counters } = makeService({ QUOTA_FREE_DAILY_VIDEOS: '1' });
    const key = await service.reserveMedia(free, 'video');
    service.now = () => new Date('2026-10-10T19:00:00Z'); // next day in IST
    await service.releaseMedia(key);
    expect(counters.get('video:user:u1:2026-10-10')).toBe(0);
    await expect(service.reserveMedia(free, 'video')).resolves.toBe('video:user:u1:2026-10-11');
  });

  it('guests are asked to log in', async () => {
    const { service } = makeService();
    const err = await service.reserveMedia(guest, 'image').catch((e) => e);
    expect(err.getResponse()).toMatchObject({ code: 'image_quota_exceeded', scope: 'guest' });
    expect(err.getResponse().message).toMatch(/Log in/);
  });

  it('Pro has a monthly image + video budget, separate from the chat budget', async () => {
    const spend = (args: any) => (args.where.taskType.in ? 3.5 : 0.2); // media $3.50, chat $0.20
    const { service } = makeService({ QUOTA_PRO_MONTHLY_MEDIA_BUDGET_USD: '3', QUOTA_PRO_MONTHLY_BUDGET_USD: '5' }, spend);
    const pro = { tier: 'pro' as const, userId: 'p1' };
    const err = await service.reserveMedia(pro, 'video').catch((e) => e);
    expect(err.getResponse()).toMatchObject({ code: 'video_quota_exceeded', resetsAt: '2026-10-31T18:30:00.000Z' });
    expect(err.getResponse().message).toMatch(/this month/);
    // Videos don't push the chat onto the standard models
    expect((await service.check(pro)).routingTier).toBe('pro');
  });

  it('the month starts at midnight IST, not UTC', () => {
    const { service } = makeService();
    service.now = () => new Date('2026-10-31T19:00:00Z'); // 1 Nov 00:30 IST
    expect(service.monthStart().toISOString()).toBe('2026-10-31T18:30:00.000Z');
  });
});

describe('voice typing and prompt improvements (useHelper)', () => {
  it('have a daily cap, guests the smallest', async () => {
    const { service } = makeService({ QUOTA_GUEST_DAILY_VOICE: '2' });
    await service.useHelper(guest, 'voice');
    await service.useHelper(guest, 'voice');
    const err = await service.useHelper(guest, 'voice').catch((e) => e);
    expect(err.getStatus()).toBe(429);
    expect(err.getResponse()).toMatchObject({ code: 'voice_quota_exceeded', scope: 'guest' });
    // Another guest (another IP) still has theirs
    await expect(service.useHelper({ tier: 'guest', ip: '198.51.100.1' }, 'voice')).resolves.toBeUndefined();
  });

  it('never lets messages sent at the same moment go over the daily limit', async () => {
    const { service, counters } = makeService({ QUOTA_FREE_DAILY_MESSAGES: '3' });
    const free = { tier: 'free' as const, userId: 'u1' };
    // All five pass the read-only check first, as parallel requests would
    await Promise.all(Array.from({ length: 5 }, () => service.check(free)));
    const results = await Promise.allSettled(Array.from({ length: 5 }, () => service.consume(free)));
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(3);
    const rejected = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect(rejected.reason).toBeInstanceOf(QuotaExceededException);
    expect(counters.get('user:u1:2026-10-10')).toBe(3);
  });

  it('gives back a lost video to the day it was counted on', async () => {
    const { service, counters } = makeService();
    await service.reserveMedia({ tier: 'free', userId: 'u1' }, 'video');
    service.now = () => new Date('2026-10-11T10:00:00Z'); // the next day
    await service.releaseMedia(service.mediaKeyFor('u1', 'video', new Date('2026-10-10T10:00:00Z')));
    expect(counters.get('video:user:u1:2026-10-10')).toBe(0);
  });
});
