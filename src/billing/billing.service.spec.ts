import { BadRequestException, ForbiddenException, ServiceUnavailableException } from '@nestjs/common';
import { createHmac } from 'node:crypto';
import { BillingService } from './billing.service.js';

const KEY_SECRET = 'test_key_secret';
const WEBHOOK_SECRET = 'test_webhook_secret';
const NOW = new Date('2026-10-10T12:00:00Z');
const DAY = 24 * 60 * 60 * 1000;

const user = { id: 'u1', email: 'u@example.com', name: 'U', plan: 'free' } as any;

function makeService(env: Record<string, string> = {}, dbUser: { plan: string; planExpiresAt: Date | null } = { plan: 'free', planExpiresAt: null }) {
  const payments = new Map<string, any>();
  const users = new Map<string, any>([['u1', { ...dbUser }]]);
  const prisma: any = {
    payment: {
      create: vi.fn(async ({ data }: any) => payments.set(data.orderId, { ...data })),
      findUnique: vi.fn(async ({ where }: any) => payments.get(where.orderId) ?? null),
      updateMany: vi.fn(async ({ where, data }: any) => {
        const p = payments.get(where.orderId);
        // { status: 'paid' } (refund) or { status: { not: 'paid' } } (activation)
        if (!p || (where.status === 'paid' ? p.status !== 'paid' : p.status === 'paid')) return { count: 0 };
        Object.assign(p, data);
        return { count: 1 };
      }),
    },
    user: {
      findUnique: vi.fn(async ({ where }: any) => users.get(where.id) ?? null),
      update: vi.fn(async ({ where, data }: any) => Object.assign(users.get(where.id), data)),
    },
  };
  prisma.$transaction = vi.fn(async (fn: any) => fn(prisma));
  const quota = { config: { dailyMessages: { guest: 10, free: 30, pro: 0 }, proMonthlyBudgetUsd: 5 } };
  const config = {
    get: (k: string) =>
      ({ RAZORPAY_KEY_ID: 'rzp_test_123', RAZORPAY_KEY_SECRET: KEY_SECRET, RAZORPAY_WEBHOOK_SECRET: WEBHOOK_SECRET, ...env })[k],
  };
  const service = new BillingService(prisma, quota as any, config as any);
  service.now = () => NOW;
  service.fetchImpl = vi.fn(async () => ({
    ok: true,
    json: async () => ({ id: 'order_ABC', amount: 49900, currency: 'INR' }),
  })) as any;
  return { service, prisma, payments, users };
}

const sign = (orderId: string, paymentId: string) =>
  createHmac('sha256', KEY_SECRET).update(`${orderId}|${paymentId}`).digest('hex');

describe('BillingService', () => {
  it('reports payments as disabled without Razorpay keys', async () => {
    const { service } = makeService({ RAZORPAY_KEY_ID: '', RAZORPAY_KEY_SECRET: '' });
    expect(service.plans().paymentsEnabled).toBe(false);
    await expect(service.createOrder(user)).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('exposes real prices and limits for the pricing screen', () => {
    const { service } = makeService({ PRO_PRICE_INR: '599' });
    expect(service.plans()).toMatchObject({
      paymentsEnabled: true,
      currency: 'INR',
      free: { dailyMessages: 30 },
      pro: { price: 599, periodDays: 30, dailyMessages: null, monthlyPremiumBudgetUsd: 5 },
    });
  });

  it('creates a Razorpay order in paise and records it as pending', async () => {
    const { service, payments } = makeService();
    const order = await service.createOrder(user);
    const call = (service.fetchImpl as any).mock.calls[0];
    expect(JSON.parse(call[1].body)).toMatchObject({ amount: 49900, currency: 'INR' });
    expect(call[1].headers.Authorization).toMatch(/^Basic /);
    expect(order).toMatchObject({ keyId: 'rzp_test_123', orderId: 'order_ABC', amount: 49900 });
    expect(payments.get('order_ABC')).toMatchObject({ userId: 'u1', status: 'created', periodDays: 30 });
  });

  it('activates Pro for 30 days after a valid checkout signature', async () => {
    const { service, users } = makeService();
    await service.createOrder(user);
    const res = await service.verifyCheckout(user, 'order_ABC', 'pay_1', sign('order_ABC', 'pay_1'));
    expect(res.plan).toBe('pro');
    expect(users.get('u1')).toMatchObject({ plan: 'pro', planExpiresAt: new Date(NOW.getTime() + 30 * DAY) });
  });

  it('rejects a forged signature and leaves the plan unchanged', async () => {
    const { service, users } = makeService();
    await service.createOrder(user);
    await expect(service.verifyCheckout(user, 'order_ABC', 'pay_1', 'deadbeef'.repeat(8))).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(users.get('u1').plan).toBe('free');
  });

  it("refuses to verify someone else's order", async () => {
    const { service } = makeService();
    await service.createOrder(user);
    await expect(
      service.verifyCheckout({ ...user, id: 'intruder' }, 'order_ABC', 'pay_1', sign('order_ABC', 'pay_1')),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('grants the period only once per order (browser + webhook both arriving)', async () => {
    const { service, users } = makeService();
    await service.createOrder(user);
    await service.verifyCheckout(user, 'order_ABC', 'pay_1', sign('order_ABC', 'pay_1'));
    await service.verifyCheckout(user, 'order_ABC', 'pay_1', sign('order_ABC', 'pay_1'));
    await service.activate('order_ABC', 'pay_1');
    expect(users.get('u1').planExpiresAt).toEqual(new Date(NOW.getTime() + 30 * DAY));
  });

  it('stacks an early renewal on top of the remaining Pro time', async () => {
    const remaining = new Date(NOW.getTime() + 10 * DAY);
    const { service, users } = makeService({}, { plan: 'pro', planExpiresAt: remaining });
    await service.createOrder(user);
    await service.verifyCheckout(user, 'order_ABC', 'pay_1', sign('order_ABC', 'pay_1'));
    expect(users.get('u1').planExpiresAt).toEqual(new Date(remaining.getTime() + 30 * DAY));
  });

  describe('webhook', () => {
    const body = (amount = 49900, event = 'payment.captured') =>
      Buffer.from(JSON.stringify({ event, payload: { payment: { entity: { id: 'pay_9', order_id: 'order_ABC', amount, currency: 'INR' } } } }));
    const sig = (raw: Buffer) => createHmac('sha256', WEBHOOK_SECRET).update(raw).digest('hex');

    it('activates Pro from a correctly signed payment.captured event', async () => {
      const { service, users } = makeService();
      await service.createOrder(user);
      const raw = body();
      await service.handleWebhook(raw, sig(raw));
      expect(users.get('u1').plan).toBe('pro');
    });

    it('rejects an unsigned or tampered webhook', async () => {
      const { service, users } = makeService();
      await service.createOrder(user);
      const raw = body();
      await expect(service.handleWebhook(raw, 'abcd')).rejects.toBeInstanceOf(BadRequestException);
      await expect(service.handleWebhook(body(100), sig(raw))).rejects.toBeInstanceOf(BadRequestException);
      expect(users.get('u1').plan).toBe('free');
    });

    it('ignores a signed event whose amount does not match the order', async () => {
      const { service, users } = makeService();
      await service.createOrder(user);
      const raw = body(100);
      await expect(service.handleWebhook(raw, sig(raw))).resolves.toMatchObject({ ignored: 'amount mismatch' });
      expect(users.get('u1').plan).toBe('free');
    });

    const refund = (amountRefunded: number) =>
      Buffer.from(
        JSON.stringify({
          event: 'refund.processed',
          payload: {
            refund: { entity: { id: 'rfnd_1', payment_id: 'pay_9', amount: amountRefunded } },
            payment: { entity: { id: 'pay_9', order_id: 'order_ABC', amount: 49900, amount_refunded: amountRefunded, currency: 'INR' } },
          },
        }),
      );

    it('takes Pro back after a full refund, only once', async () => {
      const { service, users, payments } = makeService();
      await service.createOrder(user);
      const paid = body();
      await service.handleWebhook(paid, sig(paid));
      expect(users.get('u1').plan).toBe('pro');

      const raw = refund(49900);
      await expect(service.handleWebhook(raw, sig(raw))).resolves.toMatchObject({ revoked: true });
      expect(users.get('u1')).toMatchObject({ plan: 'free', planExpiresAt: null });
      expect(payments.get('order_ABC').status).toBe('refunded');
      // Razorpay retries webhooks: a repeat changes nothing
      await expect(service.handleWebhook(raw, sig(raw))).resolves.toMatchObject({ revoked: false });
    });

    it('a refund of one renewal keeps the rest of the stacked Pro time', async () => {
      const { service, users } = makeService({}, { plan: 'pro', planExpiresAt: new Date(NOW.getTime() + 10 * DAY) });
      await service.createOrder(user);
      const paid = body();
      await service.handleWebhook(paid, sig(paid));
      expect(users.get('u1').planExpiresAt).toEqual(new Date(NOW.getTime() + 40 * DAY));
      const raw = refund(49900);
      await service.handleWebhook(raw, sig(raw));
      expect(users.get('u1')).toMatchObject({ plan: 'pro', planExpiresAt: new Date(NOW.getTime() + 10 * DAY) });
    });

    it('keeps the plan after a partial refund', async () => {
      const { service, users } = makeService();
      await service.createOrder(user);
      const paid = body();
      await service.handleWebhook(paid, sig(paid));
      const raw = refund(10000);
      await expect(service.handleWebhook(raw, sig(raw))).resolves.toMatchObject({ ignored: 'partial refund' });
      expect(users.get('u1').plan).toBe('pro');
    });
  });
});
