import { QuotaExceededException, QuotaService } from './quota.service.js';

function makeService(env: Record<string, string> = {}, monthSpend = 0) {
  const counters = new Map<string, number>();
  const prisma = {
    usageCounter: {
      findUnique: vi.fn(async ({ where }: any) => (counters.has(where.key) ? { count: counters.get(where.key) } : null)),
      upsert: vi.fn(async ({ where }: any) => counters.set(where.key, (counters.get(where.key) ?? 0) + 1)),
      deleteMany: vi.fn(),
    },
    llmRequestLog: {
      aggregate: vi.fn(async () => ({ _sum: { actualCostUsd: monthSpend } })),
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
      await expect(service.checkImage(vip)).resolves.toBeUndefined();
      await service.consumeImage(vip);
      await expect(service.checkVideo(vip)).resolves.toBeUndefined();
      await service.consumeVideo(vip);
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
