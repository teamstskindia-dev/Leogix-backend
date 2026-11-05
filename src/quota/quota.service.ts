import { HttpException, HttpStatus, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash } from 'node:crypto';
import { PrismaService } from '../prisma/prisma.service.js';
import type { UserTier } from '../llm/llm.types.js';

export interface QuotaSubject {
  tier: UserTier;
  userId?: string;
  ip?: string;
  // On the QUOTA_UNLIMITED_EMAILS list: no daily limits and no monthly budget
  unlimited?: boolean;
}

export interface QuotaConfig {
  dailyMessages: Record<UserTier, number>; // 0 = unlimited
  dailySearches: Record<UserTier, number>; // live web searches per day (about $0.001 each with Parallel fast); 0 = none
  dailyImages: Record<UserTier, number>; // generated images per day (about $0.01-0.05 each); 0 = none
  dailyVideos: Record<UserTier, number>; // generated video clips per day (about $0.15-0.60 each); 0 = none
  proMonthlyBudgetUsd: number; // 0 = unlimited
  timeZone: string;
}

export interface QuotaDecision {
  // Tier the router should use: an over-budget Pro user is routed like a guest (economy only)
  routingTier: UserTier;
  notice?: string;
}

export class QuotaExceededException extends HttpException {
  constructor(tier: UserTier, limit: number, resetsAt: string) {
    const message =
      tier === 'guest'
        ? `You've reached the ${limit} free messages for today. Log in to keep chatting.`
        : `You've used all ${limit} messages for today. Your limit resets at midnight.`;
    super({ statusCode: 429, code: 'quota_exceeded', scope: tier, limit, resetsAt, message }, HttpStatus.TOO_MANY_REQUESTS);
  }
}

function num(value: string | undefined, fallback: number) {
  const n = value === undefined || value === '' ? NaN : Number(value);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

export function loadQuotaConfig(get: (key: string) => string | undefined): QuotaConfig {
  return {
    dailyMessages: {
      guest: num(get('QUOTA_GUEST_DAILY_MESSAGES'), 10),
      free: num(get('QUOTA_FREE_DAILY_MESSAGES'), 30),
      pro: num(get('QUOTA_PRO_DAILY_MESSAGES'), 0),
    },
    dailySearches: {
      guest: num(get('QUOTA_GUEST_DAILY_SEARCHES'), 3),
      free: num(get('QUOTA_FREE_DAILY_SEARCHES'), 15),
      pro: num(get('QUOTA_PRO_DAILY_SEARCHES'), 100),
    },
    // Guests can't create images: they are saved to the account's storage
    dailyImages: {
      guest: 0,
      free: num(get('QUOTA_FREE_DAILY_IMAGES'), 10),
      pro: num(get('QUOTA_PRO_DAILY_IMAGES'), 50),
    },
    // Videos cost 10x an image, so the allowance is small
    dailyVideos: {
      guest: 0,
      free: num(get('QUOTA_FREE_DAILY_VIDEOS'), 1),
      pro: num(get('QUOTA_PRO_DAILY_VIDEOS'), 10),
    },
    proMonthlyBudgetUsd: num(get('QUOTA_PRO_MONTHLY_BUDGET_USD'), 5),
    timeZone: get('QUOTA_TIMEZONE') || 'Asia/Kolkata',
  };
}

/**
 * Per-day message quotas (guests by hashed IP, users by id) and a monthly cost budget for Pro.
 * Counters live in Postgres so they survive restarts and work across several server instances.
 */
@Injectable()
export class QuotaService {
  private readonly logger = new Logger(QuotaService.name);
  readonly config: QuotaConfig;
  private readonly ipSalt: string;
  now: () => Date = () => new Date();

  constructor(
    private readonly prisma: PrismaService,
    configService: ConfigService,
  ) {
    this.config = loadQuotaConfig((k) => configService.get<string>(k));
    this.ipSalt = configService.get<string>('JWT_SECRET') ?? 'leogix';
  }

  /** "YYYY-MM-DD" of the current day in the quota time zone. */
  private dayStamp(date = this.now()) {
    return new Intl.DateTimeFormat('en-CA', { timeZone: this.config.timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
  }

  /** Start of the next day in the quota time zone, as an ISO string (for "resets at"). */
  nextResetIso(date = this.now()) {
    const today = this.dayStamp(date);
    // Find the first instant whose local date differs from today (walk in hour steps, then refine)
    let t = date.getTime();
    while (this.dayStamp(new Date(t)) === today) t += 60 * 60 * 1000;
    let lo = t - 60 * 60 * 1000;
    while (t - lo > 1000) {
      const mid = Math.floor((lo + t) / 2);
      if (this.dayStamp(new Date(mid)) === today) lo = mid;
      else t = mid;
    }
    // t is within a second after the boundary; time-zone offsets are whole minutes, so round down
    return new Date(Math.floor(t / 60000) * 60000).toISOString();
  }

  /** Guests are keyed by a salted hash of their IP: raw IPs are never stored. */
  private counterKey(subject: QuotaSubject, kind: 'message' | 'search' | 'image' | 'video' = 'message') {
    const who = subject.userId
      ? `user:${subject.userId}`
      : `guest:${createHash('sha256').update(`${this.ipSalt}:${subject.ip ?? 'unknown'}`).digest('hex').slice(0, 32)}`;
    return `${kind === 'message' ? '' : `${kind}:`}${who}:${this.dayStamp()}`;
  }

  private dailyLimit(subject: QuotaSubject) {
    return this.config.dailyMessages[subject.tier];
  }

  private async todayCount(subject: QuotaSubject) {
    const row = await this.prisma.usageCounter.findUnique({ where: { key: this.counterKey(subject) } });
    return row?.count ?? 0;
  }

  private async monthSpendUsd(userId: string) {
    const now = this.now();
    const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    const agg = await this.prisma.llmRequestLog.aggregate({
      where: { userId, createdAt: { gte: monthStart }, status: { in: ['success', 'aborted'] } },
      _sum: { actualCostUsd: true },
    });
    return agg._sum.actualCostUsd ?? 0;
  }

  /**
   * Run before routing. Throws QuotaExceededException when the daily message limit is used up;
   * otherwise tells the router which tier to use (Pro over its monthly budget → economy only).
   */
  async check(subject: QuotaSubject): Promise<QuotaDecision> {
    if (subject.unlimited) return { routingTier: subject.tier };
    const limit = this.dailyLimit(subject);
    if (limit > 0 && (await this.todayCount(subject)) >= limit) {
      throw new QuotaExceededException(subject.tier, limit, this.nextResetIso());
    }

    if (subject.tier === 'pro' && subject.userId && this.config.proMonthlyBudgetUsd > 0) {
      const spent = await this.monthSpendUsd(subject.userId);
      if (spent >= this.config.proMonthlyBudgetUsd) {
        return {
          routingTier: 'guest',
          notice: "You've used this month's premium allowance, so replies now use our fast standard models until next month.",
        };
      }
    }
    return { routingTier: subject.tier };
  }

  /** Whether this user may run another live web search today (a search counts once it is used). */
  async canSearch(subject: QuotaSubject): Promise<boolean> {
    if (subject.unlimited) return true;
    const limit = this.config.dailySearches[subject.tier];
    if (limit <= 0) return false;
    const row = await this.prisma.usageCounter.findUnique({ where: { key: this.counterKey(subject, 'search') } });
    return (row?.count ?? 0) < limit;
  }

  async consumeSearch(subject: QuotaSubject): Promise<void> {
    const key = this.counterKey(subject, 'search');
    await this.prisma.usageCounter.upsert({ where: { key }, create: { key, count: 1 }, update: { count: { increment: 1 } } });
  }

  private async imagesToday(subject: QuotaSubject) {
    const row = await this.prisma.usageCounter.findUnique({ where: { key: this.counterKey(subject, 'image') } });
    return row?.count ?? 0;
  }

  /** Throws when this user can't create another image today (guests can't create images at all). */
  async checkImage(subject: QuotaSubject): Promise<void> {
    if (subject.unlimited) return;
    const limit = this.config.dailyImages[subject.tier];
    if (limit > 0 && (await this.imagesToday(subject)) < limit) return;
    const message =
      limit <= 0
        ? subject.tier === 'guest'
          ? 'Log in to create images with Leo.'
          : "Image creation isn't included in your plan."
        : `You've created all ${limit} images for today. Your limit resets at midnight.`;
    throw new HttpException(
      { statusCode: 429, code: 'image_quota_exceeded', scope: subject.tier, limit, resetsAt: this.nextResetIso(), message },
      HttpStatus.TOO_MANY_REQUESTS,
    );
  }

  /** Counts one image, once it was actually created (failed generations are not billed or counted). */
  async consumeImage(subject: QuotaSubject): Promise<void> {
    const key = this.counterKey(subject, 'image');
    await this.prisma.usageCounter.upsert({ where: { key }, create: { key, count: 1 }, update: { count: { increment: 1 } } });
  }

  private async videosToday(subject: QuotaSubject) {
    const row = await this.prisma.usageCounter.findUnique({ where: { key: this.counterKey(subject, 'video') } });
    return row?.count ?? 0;
  }

  /** Throws when this user can't create another video today (guests can't create videos at all). */
  async checkVideo(subject: QuotaSubject): Promise<void> {
    if (subject.unlimited) return;
    const limit = this.config.dailyVideos[subject.tier];
    if (limit > 0 && (await this.videosToday(subject)) < limit) return;
    const message =
      limit <= 0
        ? subject.tier === 'guest'
          ? 'Log in to create videos with Leo.'
          : "Video creation isn't included in your plan."
        : `You've created ${limit === 1 ? 'your video' : `all ${limit} videos`} for today. Your limit resets at midnight.`;
    throw new HttpException(
      { statusCode: 429, code: 'video_quota_exceeded', scope: subject.tier, limit, resetsAt: this.nextResetIso(), message },
      HttpStatus.TOO_MANY_REQUESTS,
    );
  }

  /**
   * Counts one video when it starts (a clip takes minutes, so counting at the end would let
   * several start at once); a video that fails is given back with refundVideo.
   */
  async consumeVideo(subject: QuotaSubject): Promise<void> {
    const key = this.counterKey(subject, 'video');
    await this.prisma.usageCounter.upsert({ where: { key }, create: { key, count: 1 }, update: { count: { increment: 1 } } });
  }

  async refundVideo(subject: QuotaSubject): Promise<void> {
    const key = this.counterKey(subject, 'video');
    await this.prisma.usageCounter.updateMany({ where: { key, count: { gt: 0 } }, data: { count: { decrement: 1 } } });
  }

  /** Counts one message. Called after routing succeeded, right before generation. */
  async consume(subject: QuotaSubject): Promise<void> {
    const key = this.counterKey(subject);
    await this.prisma.usageCounter.upsert({
      where: { key },
      create: { key, count: 1 },
      update: { count: { increment: 1 } },
    });
    // Occasionally drop counters older than a week so the table stays tiny
    if (Math.random() < 0.01) void this.prune();
  }

  private async prune() {
    try {
      const cutoff = new Date(this.now().getTime() - 7 * 24 * 60 * 60 * 1000);
      await this.prisma.usageCounter.deleteMany({ where: { updatedAt: { lt: cutoff } } });
    } catch (err: any) {
      this.logger.warn(`Could not prune usage counters: ${err?.message}`);
    }
  }

  /** Usage summary for the UI ("8 of 30 messages left today"). */
  async usage(subject: QuotaSubject) {
    // Unlimited: no limits to show (0 / null hide the "x left today" lines in the app)
    if (subject.unlimited) {
      return {
        tier: subject.tier,
        unlimited: true,
        daily: { used: await this.todayCount(subject), limit: null, remaining: null },
        images: { used: await this.imagesToday(subject), limit: 0, remaining: 0 },
        videos: { used: await this.videosToday(subject), limit: 0, remaining: 0 },
        resetsAt: this.nextResetIso(),
        monthly: undefined,
      };
    }
    const limit = this.dailyLimit(subject);
    const used = await this.todayCount(subject);
    const monthly =
      subject.tier === 'pro' && subject.userId && this.config.proMonthlyBudgetUsd > 0
        ? { spentUsd: Number((await this.monthSpendUsd(subject.userId)).toFixed(4)), budgetUsd: this.config.proMonthlyBudgetUsd }
        : undefined;
    const imageLimit = this.config.dailyImages[subject.tier];
    const imagesUsed = imageLimit > 0 ? await this.imagesToday(subject) : 0;
    const videoLimit = this.config.dailyVideos[subject.tier];
    const videosUsed = videoLimit > 0 ? await this.videosToday(subject) : 0;
    return {
      tier: subject.tier,
      daily: { used, limit: limit > 0 ? limit : null, remaining: limit > 0 ? Math.max(0, limit - used) : null },
      images: { used: imagesUsed, limit: imageLimit, remaining: Math.max(0, imageLimit - imagesUsed) },
      videos: { used: videosUsed, limit: videoLimit, remaining: Math.max(0, videoLimit - videosUsed) },
      resetsAt: this.nextResetIso(),
      monthly,
    };
  }
}
