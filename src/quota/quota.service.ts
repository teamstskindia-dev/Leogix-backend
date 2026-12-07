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
  dailyVoice: Record<UserTier, number>; // voice-typing clips per day; 0 = unlimited
  dailyEnhance: Record<UserTier, number>; // prompt rewrites per day; 0 = unlimited
  proMonthlyBudgetUsd: number; // chat spend; 0 = unlimited
  proMonthlyMediaBudgetUsd: number; // image + video spend; 0 = unlimited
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

type CounterKind = 'message' | 'search' | 'image' | 'video' | 'voice' | 'enhance';
export type MediaKind = 'image' | 'video';
const MEDIA_TASKS = ['image_generation', 'video_generation'];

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
    // Small helper calls, but open to guests: a daily cap keeps a script from running up the bill
    dailyVoice: {
      guest: num(get('QUOTA_GUEST_DAILY_VOICE'), 20),
      free: num(get('QUOTA_FREE_DAILY_VOICE'), 100),
      pro: num(get('QUOTA_PRO_DAILY_VOICE'), 300),
    },
    dailyEnhance: {
      guest: num(get('QUOTA_GUEST_DAILY_ENHANCE'), 10),
      free: num(get('QUOTA_FREE_DAILY_ENHANCE'), 50),
      pro: num(get('QUOTA_PRO_DAILY_ENHANCE'), 200),
    },
    proMonthlyBudgetUsd: num(get('QUOTA_PRO_MONTHLY_BUDGET_USD'), 5),
    // Videos cost up to $0.80 each: without a monthly cap, 10 a day would far exceed the plan price
    proMonthlyMediaBudgetUsd: num(get('QUOTA_PRO_MONTHLY_MEDIA_BUDGET_USD'), 3),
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
  private counterKey(subject: QuotaSubject, kind: CounterKind = 'message', date = this.now()) {
    const who = subject.userId
      ? `user:${subject.userId}`
      : `guest:${createHash('sha256').update(`${this.ipSalt}:${subject.ip ?? 'unknown'}`).digest('hex').slice(0, 32)}`;
    return `${kind === 'message' ? '' : `${kind}:`}${who}:${this.dayStamp(date)}`;
  }

  /**
   * The counter a user's image or video was taken from on a given day: lets a clip whose job was
   * lost (e.g. the server restarted while it was being made) be given back afterwards.
   */
  mediaKeyFor(userId: string, kind: MediaKind, date: Date) {
    return this.counterKey({ tier: 'free', userId }, kind, date);
  }

  private dailyLimit(subject: QuotaSubject) {
    return this.config.dailyMessages[subject.tier];
  }

  private async countToday(subject: QuotaSubject, kind: CounterKind) {
    const row = await this.prisma.usageCounter.findUnique({ where: { key: this.counterKey(subject, kind) } });
    return row?.count ?? 0;
  }

  private async todayCount(subject: QuotaSubject) {
    return await this.countToday(subject, 'message');
  }

  /** How far the quota time zone is ahead of UTC at this instant, in ms. */
  private zoneOffsetMs(date: Date) {
    const parts = Object.fromEntries(
      new Intl.DateTimeFormat('en-US', {
        timeZone: this.config.timeZone,
        hourCycle: 'h23',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
      })
        .formatToParts(date)
        .map((p) => [p.type, p.value]),
    );
    const local = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute, +parts.second);
    return local - Math.floor(date.getTime() / 1000) * 1000;
  }

  /** Midnight on the 1st of this month (or a later one) in the quota time zone, not UTC. */
  monthStart(date = this.now(), monthsAhead = 0) {
    const [y, m] = this.dayStamp(date).split('-').map(Number);
    const wall = Date.UTC(y, m - 1 + monthsAhead, 1);
    let t = wall - this.zoneOffsetMs(new Date(wall));
    t = wall - this.zoneOffsetMs(new Date(t)); // daylight-saving zones: the offset at that moment
    return new Date(t);
  }

  /** This month's spend: chat only, or images and videos only (each has its own budget). */
  private async monthSpendUsd(userId: string, what: 'chat' | 'media' = 'chat') {
    const agg = await this.prisma.llmRequestLog.aggregate({
      where: {
        userId,
        createdAt: { gte: this.monthStart() },
        status: { in: ['success', 'aborted'] },
        taskType: what === 'media' ? { in: MEDIA_TASKS } : { notIn: MEDIA_TASKS },
      },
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

  /** Adds one to a counter and returns the new count (one atomic database update). */
  private async increment(key: string) {
    const row = await this.prisma.usageCounter.upsert({ where: { key }, create: { key, count: 1 }, update: { count: { increment: 1 } } });
    return row.count;
  }

  private async decrement(key: string) {
    await this.prisma.usageCounter.updateMany({ where: { key, count: { gt: 0 } }, data: { count: { decrement: 1 } } });
  }

  private mediaError(subject: QuotaSubject, kind: MediaKind, limit: number, monthly = false) {
    const message = monthly
      ? "You've used this month's image and video allowance. It renews on the 1st."
      : limit <= 0
        ? subject.tier === 'guest'
          ? `Log in to create ${kind}s with Leo.`
          : `${kind === 'image' ? 'Image' : 'Video'} creation isn't included in your plan.`
        : kind === 'video'
          ? `You've created ${limit === 1 ? 'your video' : `all ${limit} videos`} for today. Your limit resets at midnight.`
          : `You've created all ${limit} images for today. Your limit resets at midnight.`;
    const resetsAt = monthly ? this.monthStart(this.now(), 1).toISOString() : this.nextResetIso();
    return new HttpException(
      { statusCode: 429, code: `${kind}_quota_exceeded`, scope: subject.tier, limit, resetsAt, message },
      HttpStatus.TOO_MANY_REQUESTS,
    );
  }

  /**
   * Takes one image or video from today's allowance before it is made, or throws (429). The
   * counter goes up first and back down if that went over the limit, so requests sent at the
   * same moment can't all pass a "still below the limit" check. Give it back with releaseMedia
   * when nothing is made. Returns the counter's key, so a clip that fails after midnight is
   * given back to the day it was counted on.
   */
  async reserveMedia(subject: QuotaSubject, kind: MediaKind): Promise<string> {
    const key = this.counterKey(subject, kind);
    // Unlimited accounts are still counted (the usage view shows them), never stopped
    if (subject.unlimited) {
      await this.increment(key);
      return key;
    }
    const limit = kind === 'image' ? this.config.dailyImages[subject.tier] : this.config.dailyVideos[subject.tier];
    if (limit <= 0) throw this.mediaError(subject, kind, limit);
    if (subject.tier === 'pro' && subject.userId && this.config.proMonthlyMediaBudgetUsd > 0) {
      if ((await this.monthSpendUsd(subject.userId, 'media')) >= this.config.proMonthlyMediaBudgetUsd) {
        throw this.mediaError(subject, kind, limit, true);
      }
    }
    if ((await this.increment(key)) > limit) {
      await this.decrement(key);
      throw this.mediaError(subject, kind, limit);
    }
    return key;
  }

  /** Gives back a reserved image or video (it failed, was refused or never started). */
  async releaseMedia(key: string | undefined): Promise<void> {
    if (key) await this.decrement(key);
  }

  /**
   * Counts one voice clip or prompt rewrite, or throws (429) when today's are used up. They
   * are cheap, but open to guests, so a daily cap stops a script from calling them all day.
   */
  async useHelper(subject: QuotaSubject, kind: 'voice' | 'enhance'): Promise<void> {
    if (subject.unlimited) return;
    const limit = (kind === 'voice' ? this.config.dailyVoice : this.config.dailyEnhance)[subject.tier];
    if (limit <= 0) return;
    const key = this.counterKey(subject, kind);
    if ((await this.increment(key)) <= limit) return;
    await this.decrement(key);
    const message =
      kind === 'voice'
        ? subject.tier === 'guest'
          ? "You've used today's voice typing. Log in to keep using it, or type your message."
          : "You've used today's voice typing. Please type your message; it resets at midnight."
        : subject.tier === 'guest'
          ? "You've used today's prompt improvements. Log in to keep using them."
          : "You've used today's prompt improvements. They reset at midnight.";
    throw new HttpException(
      { statusCode: 429, code: `${kind}_quota_exceeded`, scope: subject.tier, limit, resetsAt: this.nextResetIso(), message },
      HttpStatus.TOO_MANY_REQUESTS,
    );
  }

  /**
   * Counts one message. Called after routing succeeded, right before generation. The counter goes
   * up first and back down when that went over the limit (429), so messages sent at the same
   * moment can't all pass the earlier check() and go over the daily limit together.
   */
  async consume(subject: QuotaSubject): Promise<void> {
    const key = this.counterKey(subject);
    const count = await this.increment(key);
    const limit = subject.unlimited ? 0 : this.dailyLimit(subject);
    if (limit > 0 && count > limit) {
      await this.decrement(key);
      throw new QuotaExceededException(subject.tier, limit, this.nextResetIso());
    }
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
        images: { used: await this.countToday(subject, 'image'), limit: 0, remaining: 0 },
        videos: { used: await this.countToday(subject, 'video'), limit: 0, remaining: 0 },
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
    const imagesUsed = imageLimit > 0 ? await this.countToday(subject, 'image') : 0;
    const videoLimit = this.config.dailyVideos[subject.tier];
    const videosUsed = videoLimit > 0 ? await this.countToday(subject, 'video') : 0;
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
