import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { PrismaService } from '../prisma/prisma.service.js';
import { QuotaService } from '../quota/quota.service.js';
import type { AuthUser } from '../auth/authenticated-request.js';

const RAZORPAY_API = 'https://api.razorpay.com/v1';

export interface BillingConfig {
  keyId?: string;
  keySecret?: string;
  webhookSecret?: string;
  proPrice: number; // in rupees
  proPeriodDays: number;
  currency: string;
}

function num(v: string | undefined, fallback: number) {
  const n = v === undefined || v === '' ? NaN : Number(v);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export function loadBillingConfig(get: (k: string) => string | undefined): BillingConfig {
  return {
    keyId: get('RAZORPAY_KEY_ID') || undefined,
    keySecret: get('RAZORPAY_KEY_SECRET') || undefined,
    webhookSecret: get('RAZORPAY_WEBHOOK_SECRET') || undefined,
    proPrice: num(get('PRO_PRICE_INR'), 499),
    proPeriodDays: num(get('PRO_PLAN_DAYS'), 30),
    currency: 'INR',
  };
}

/** Constant-time comparison of two hex HMACs. */
function safeEqualHex(a: string, b: string) {
  const ab = Buffer.from(a, 'hex');
  const bb = Buffer.from(b, 'hex');
  return ab.length === bb.length && ab.length > 0 && timingSafeEqual(ab, bb);
}

const hmacHex = (secret: string, data: string | Buffer) => createHmac('sha256', secret).update(data).digest('hex');

/**
 * Pro purchases through Razorpay (UPI, cards, netbanking).
 *
 * Flow: createOrder → Razorpay Checkout in the browser → verifyCheckout (signature check)
 * → Pro for `proPeriodDays`. The webhook does the same activation server-to-server, so a
 * payment still counts if the user closes the tab before the browser reports back.
 * Activation is idempotent: each order can grant its period only once.
 */
@Injectable()
export class BillingService {
  private readonly logger = new Logger(BillingService.name);
  readonly config: BillingConfig;
  // Overridable in tests
  fetchImpl: typeof fetch = (...args) => fetch(...args);
  now: () => Date = () => new Date();

  constructor(
    private readonly prisma: PrismaService,
    private readonly quota: QuotaService,
    configService: ConfigService,
  ) {
    this.config = loadBillingConfig((k) => configService.get<string>(k));
  }

  isEnabled() {
    return !!this.config.keyId && !!this.config.keySecret;
  }

  /** What the pricing screen shows. Limits come from the live quota config, not hardcoded copy. */
  plans() {
    const q = this.quota.config;
    return {
      paymentsEnabled: this.isEnabled(),
      currency: this.config.currency,
      free: { dailyMessages: q.dailyMessages.free || null },
      guest: { dailyMessages: q.dailyMessages.guest || null },
      pro: {
        price: this.config.proPrice,
        periodDays: this.config.proPeriodDays,
        dailyMessages: q.dailyMessages.pro || null,
        monthlyPremiumBudgetUsd: q.proMonthlyBudgetUsd || null,
      },
    };
  }

  private authHeader() {
    return `Basic ${Buffer.from(`${this.config.keyId}:${this.config.keySecret}`).toString('base64')}`;
  }

  async createOrder(user: AuthUser) {
    if (!this.isEnabled()) {
      throw new ServiceUnavailableException("Payments aren't enabled yet. Please check back soon.");
    }
    const amount = Math.round(this.config.proPrice * 100); // paise
    const receipt = `pro_${randomBytes(8).toString('hex')}`;

    let order: { id: string; amount: number; currency: string };
    try {
      const res = await this.fetchImpl(`${RAZORPAY_API}/orders`, {
        method: 'POST',
        headers: { Authorization: this.authHeader(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ amount, currency: this.config.currency, receipt, notes: { userId: user.id, plan: 'pro' } }),
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
      order = (await res.json()) as typeof order;
    } catch (err: any) {
      this.logger.error(`Razorpay order creation failed: ${err?.message}`);
      throw new ServiceUnavailableException('Could not start the payment. Please try again.');
    }

    await this.prisma.payment.create({
      data: {
        userId: user.id,
        provider: 'razorpay',
        orderId: order.id,
        plan: 'pro',
        periodDays: this.config.proPeriodDays,
        amount: order.amount,
        currency: order.currency,
        status: 'created',
      },
    });

    // Everything the browser needs to open Razorpay Checkout (the key id is public by design)
    return {
      keyId: this.config.keyId,
      orderId: order.id,
      amount: order.amount,
      currency: order.currency,
      name: 'Ask Leo',
      description: `Ask Leo Pro — ${this.config.proPeriodDays} days`,
      prefill: { email: user.email, name: user.name ?? undefined },
    };
  }

  /** Browser-side confirmation: verify Razorpay's signature over "order_id|payment_id". */
  async verifyCheckout(user: AuthUser, orderId: string, paymentId: string, signature: string) {
    if (!this.isEnabled()) throw new ServiceUnavailableException("Payments aren't enabled yet.");

    const payment = await this.prisma.payment.findUnique({ where: { orderId } });
    if (!payment) throw new NotFoundException('Payment not found');
    if (payment.userId !== user.id) throw new ForbiddenException();

    const expected = hmacHex(this.config.keySecret!, `${orderId}|${paymentId}`);
    if (!safeEqualHex(expected, signature)) {
      this.logger.warn(`Invalid checkout signature for order ${orderId}`);
      throw new BadRequestException('Payment could not be verified.');
    }

    return await this.activate(orderId, paymentId);
  }

  /** Server-to-server confirmation from Razorpay. Signature is an HMAC of the raw request body. */
  async handleWebhook(rawBody: Buffer | undefined, signature: string | undefined) {
    if (!this.config.webhookSecret) throw new ServiceUnavailableException('Webhook not configured');
    if (!rawBody || !signature || !safeEqualHex(hmacHex(this.config.webhookSecret, rawBody), signature)) {
      throw new BadRequestException('Invalid webhook signature');
    }

    const event = JSON.parse(rawBody.toString('utf8'));
    if (event?.event === 'refund.processed') return await this.handleRefund(event);
    if (event?.event !== 'payment.captured' && event?.event !== 'order.paid') {
      return { ok: true, ignored: event?.event };
    }
    const entity = event?.payload?.payment?.entity;
    if (!entity?.order_id || !entity?.id) return { ok: true, ignored: 'no payment entity' };

    const payment = await this.prisma.payment.findUnique({ where: { orderId: entity.order_id } });
    if (!payment) return { ok: true, ignored: 'unknown order' };
    if (entity.amount !== payment.amount || entity.currency !== payment.currency) {
      this.logger.error(`Webhook amount mismatch for order ${entity.order_id}`);
      return { ok: true, ignored: 'amount mismatch' };
    }
    await this.activate(entity.order_id, entity.id);
    return { ok: true };
  }

  /**
   * Razorpay "refund.processed" (Dashboard → Webhooks): a fully refunded payment takes back the
   * Pro days it granted (Pro ends now if none are left). Partial refunds keep the plan.
   */
  private async handleRefund(event: any) {
    const payment = event?.payload?.payment?.entity;
    if (!payment?.order_id) return { ok: true, ignored: 'no payment entity' };
    const row = await this.prisma.payment.findUnique({ where: { orderId: payment.order_id } });
    if (!row) return { ok: true, ignored: 'unknown order' };
    const refunded = Number(payment.amount_refunded ?? event?.payload?.refund?.entity?.amount ?? 0);
    if (refunded < row.amount) {
      this.logger.warn(`Partial refund (${refunded}/${row.amount}) for order ${row.orderId}: plan kept`);
      return { ok: true, ignored: 'partial refund' };
    }
    return await this.revoke(row.orderId);
  }

  /** Marks a paid order refunded and removes the Pro days it granted. Only the first call changes anything. */
  async revoke(orderId: string) {
    return await this.prisma.$transaction(async (tx) => {
      const { count } = await tx.payment.updateMany({ where: { orderId, status: 'paid' }, data: { status: 'refunded' } });
      const payment = await tx.payment.findUnique({ where: { orderId } });
      if (!count || !payment?.userId) return { ok: true, revoked: false };
      const user = await tx.user.findUnique({ where: { id: payment.userId }, select: { plan: true, planExpiresAt: true } });
      if (!user || user.plan !== 'pro' || !user.planExpiresAt) return { ok: true, revoked: false };
      const now = this.now();
      const left = new Date(user.planExpiresAt.getTime() - payment.periodDays * 24 * 60 * 60 * 1000);
      const data = left > now ? { planExpiresAt: left } : { plan: 'free', planExpiresAt: null };
      await tx.user.update({ where: { id: payment.userId }, data });
      this.logger.log(`Refund for order ${orderId}: Pro ${left > now ? `now ends ${left.toISOString()}` : 'ended'} for user ${payment.userId}`);
      return { ok: true, revoked: true };
    });
  }

  /**
   * Marks the order paid and grants (or extends) Pro. Safe to call more than once for the same
   * order: only the first call changes anything.
   */
  async activate(orderId: string, paymentId: string) {
    return await this.prisma.$transaction(async (tx) => {
      const { count } = await tx.payment.updateMany({
        where: { orderId, status: { not: 'paid' } },
        data: { status: 'paid', paymentId, paidAt: this.now() },
      });
      const payment = await tx.payment.findUnique({ where: { orderId } });
      if (!payment?.userId) return { ok: true, plan: 'pro', planExpiresAt: null };

      const user = await tx.user.findUnique({
        where: { id: payment.userId },
        select: { plan: true, planExpiresAt: true },
      });
      if (count === 0 || !user) {
        return { ok: true, plan: user?.plan ?? 'pro', planExpiresAt: user?.planExpiresAt ?? null };
      }

      // Renewing early stacks on top of the remaining Pro time
      const now = this.now();
      const base =
        user.plan === 'pro' && user.planExpiresAt && user.planExpiresAt > now ? user.planExpiresAt : now;
      const planExpiresAt = new Date(base.getTime() + payment.periodDays * 24 * 60 * 60 * 1000);
      await tx.user.update({ where: { id: payment.userId }, data: { plan: 'pro', planExpiresAt } });
      this.logger.log(`Pro activated for user ${payment.userId} until ${planExpiresAt.toISOString()} (order ${orderId})`);
      return { ok: true, plan: 'pro', planExpiresAt };
    });
  }
}
