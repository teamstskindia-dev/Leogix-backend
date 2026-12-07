import RedisMock from 'ioredis-mock';
import { RedisThrottlerStorage } from './redis-throttler.storage.js';

// ioredis-mock runs the real Lua script (PTTL, INCR, PEXPIRE, SET PX), so the counting logic is tested end to end
const make = () => new RedisThrottlerStorage(new (RedisMock as any)() as any);

describe('RedisThrottlerStorage', () => {
  afterEach(() => vi.useRealTimers());

  it('counts hits in a window and reports the time left', async () => {
    const storage = make();
    const first = await storage.increment('ip:1', 60_000, 3, 60_000, 'default');
    expect(first).toEqual({ totalHits: 1, timeToExpire: 60, isBlocked: false, timeToBlockExpire: 0 });
    await storage.increment('ip:1', 60_000, 3, 60_000, 'default');
    const third = await storage.increment('ip:1', 60_000, 3, 60_000, 'default');
    expect(third.totalHits).toBe(3);
    expect(third.isBlocked).toBe(false);
  });

  it('blocks after the limit for the block duration, and stays blocked without counting further', async () => {
    const storage = make();
    for (let i = 0; i < 2; i++) await storage.increment('ip:2', 60_000, 2, 30_000, 'default');
    const over = await storage.increment('ip:2', 60_000, 2, 30_000, 'default');
    expect(over).toMatchObject({ totalHits: 3, isBlocked: true, timeToBlockExpire: 30 });
    const again = await storage.increment('ip:2', 60_000, 2, 30_000, 'default');
    expect(again.isBlocked).toBe(true);
    expect(again.totalHits).toBe(3);
  });

  it('a zero block duration blocks for the window instead of failing (SET PX 0 is an error in Redis)', async () => {
    const storage = make();
    await storage.increment('ip:3', 10_000, 1, 0, 'default');
    const over = await storage.increment('ip:3', 10_000, 1, 0, 'default');
    expect(over).toMatchObject({ isBlocked: true, timeToBlockExpire: 10 });
  });

  it('keys are separate per client and per throttler', async () => {
    const storage = make();
    await storage.increment('ip:4', 60_000, 1, 60_000, 'default');
    expect((await storage.increment('ip:5', 60_000, 1, 60_000, 'default')).totalHits).toBe(1);
    expect((await storage.increment('ip:4', 60_000, 1, 60_000, 'auth')).totalHits).toBe(1);
  });

  it('two API instances share the same counters', async () => {
    const shared = new (RedisMock as any)();
    const a = new RedisThrottlerStorage(shared);
    const b = new RedisThrottlerStorage(shared);
    await a.increment('ip:6', 60_000, 2, 60_000, 'default');
    await b.increment('ip:6', 60_000, 2, 60_000, 'default');
    expect((await a.increment('ip:6', 60_000, 2, 60_000, 'default')).isBlocked).toBe(true);
  });

  it('fails open when Redis is down: users are never blocked by an outage', async () => {
    const broken = { eval: vi.fn().mockRejectedValue(new Error('ECONNREFUSED')), on: vi.fn(), quit: vi.fn() };
    const storage = new RedisThrottlerStorage(broken as any);
    expect(await storage.increment('ip:7', 60_000, 1, 60_000, 'default')).toEqual({ totalHits: 0, timeToExpire: 60, isBlocked: false, timeToBlockExpire: 0 });
  });
});
