import { Injectable, Logger, Optional, type OnApplicationBootstrap, type OnApplicationShutdown } from '@nestjs/common';
import type { VideoJob } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service.js';
import { QuotaService } from '../quota/quota.service.js';
import { AttachmentsService } from '../uploads/attachments.service.js';
import { videoToGif } from '../videos/gif.js';
import { failedVideoReply, gifFallbackReply, VideoGenerationService } from '../videos/video-generation.service.js';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
// A video reply still without its clip after this long lost its job (e.g. the server restarted
// while it was being made). Longer than the slowest clip, so a running job is never touched.
const ORPHAN_VIDEO_AFTER_MS = 20 * MINUTE;
const ORPHAN_CHECK_EVERY_MS = 5 * MINUTE;
const CLEANUP_EVERY_MS = 6 * 60 * MINUTE;
// A video job whose process stopped touching it this long ago is picked up by another
// (the owner touches it every minute)
const VIDEO_JOB_STALE_MS = 3 * MINUTE;
const RESUME_CHECK_EVERY_MS = MINUTE;
// The provider keeps a job well past its own time limit; after this it is given up
const VIDEO_JOB_GIVE_UP_MS = 30 * MINUTE;

function num(value: string | undefined, fallback: number) {
  const n = value === undefined || value === '' ? NaN : Number(value);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

/**
 * Background housekeeping, safe to run on several instances at once (every change is conditional):
 *  - videos the provider is still making when their server stopped are picked up and delivered
 *  - videos whose job was lost get a "couldn't be made" reply and their daily allowance back
 *  - expired sign-ups and used / expired email links are deleted
 *  - request logs older than LOG_RETENTION_DAYS (default 365; 0 keeps them forever) are deleted
 */
@Injectable()
export class MaintenanceService implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(MaintenanceService.name);
  private readonly timers: ReturnType<typeof setInterval>[] = [];
  now: () => Date = () => new Date();

  constructor(
    private readonly prisma: PrismaService,
    private readonly quota: QuotaService,
    @Optional() private readonly videos?: VideoGenerationService,
    @Optional() private readonly attachments?: AttachmentsService,
  ) {}

  onApplicationBootstrap() {
    if (process.env.NODE_ENV === 'test' || process.env.VITEST || process.env.MAINTENANCE_DISABLED === 'true') return;
    const every = (ms: number, task: () => Promise<unknown>, firstAfterMs: number) => {
      const run = () => void task().catch((err: Error) => this.logger.warn(`Maintenance task failed: ${err.message}`));
      const first = setTimeout(run, firstAfterMs);
      first.unref();
      const timer = setInterval(run, ms);
      timer.unref();
      this.timers.push(first, timer);
    };
    every(RESUME_CHECK_EVERY_MS, () => this.resumeVideoJobs(), 30_000);
    every(ORPHAN_CHECK_EVERY_MS, () => this.recoverLostVideos(), MINUTE);
    every(CLEANUP_EVERY_MS, () => this.cleanup(), 2 * MINUTE);
  }

  onApplicationShutdown() {
    for (const t of this.timers) clearInterval(t);
  }

  /** Video placeholders whose clip will never come: answered with an apology, allowance given back. */
  async recoverLostVideos(): Promise<number> {
    const cutoff = new Date(this.now().getTime() - ORPHAN_VIDEO_AFTER_MS);
    const lost = await this.prisma.message.findMany({
      where: {
        role: 'assistant',
        model: 'video',
        createdAt: { lt: cutoff },
        attachments: { none: {} },
        // A job the provider may still deliver is resumed (resumeVideoJobs), not given up here
        NOT: { videoJob: { is: { status: 'running' } } },
      },
      select: { id: true, conversationId: true, createdAt: true, content: true, conversation: { select: { userId: true } } },
      take: 100,
    });
    let recovered = 0;
    for (const m of lost) {
      // Conditional: another instance (or the job itself, finishing late) may have got there first
      const { count } = await this.prisma.message.updateMany({
        where: { id: m.id, model: 'video' },
        data: { content: failedVideoReply(await this.askedText(m.conversationId, m.createdAt)), model: 'video-failed' },
      });
      if (!count) continue;
      recovered++;
      const userId = m.conversation.userId;
      // GIFs are counted on the video allowance too
      if (userId) await this.quota.releaseMedia(this.quota.mediaKeyFor(userId, 'video', m.createdAt)).catch(() => undefined);
    }
    if (recovered) this.logger.warn(`Marked ${recovered} lost video(s) as failed and gave their allowance back`);
    return recovered;
  }

  /** The user's message just before a reply, so a note is in their language (and says GIF or video). */
  private async askedText(conversationId: string, before: Date): Promise<string> {
    const asked = await this.prisma.message.findFirst({
      where: { conversationId, role: 'user', createdAt: { lte: before } },
      orderBy: { createdAt: 'desc' },
      select: { content: true },
    });
    return asked?.content ?? '';
  }

  /**
   * Videos whose server stopped (restart, crash, deploy) while the provider was making them: the
   * provider keeps making the clip, so it is checked and, once ready, saved and put in the chat as
   * if nothing happened. A job is claimed by one instance at a time (conditional update).
   */
  async resumeVideoJobs(): Promise<number> {
    if (!this.videos || !this.attachments) return 0;
    const now = this.now();
    const jobs = await this.prisma.videoJob.findMany({
      where: { status: 'running', heartbeatAt: { lt: new Date(now.getTime() - VIDEO_JOB_STALE_MS) } },
      orderBy: { createdAt: 'asc' },
      take: 20,
    });
    let delivered = 0;
    for (const job of jobs) {
      // Claimed: no other instance takes it for the next few minutes
      const { count } = await this.prisma.videoJob.updateMany({
        where: { messageId: job.messageId, status: 'running', heartbeatAt: job.heartbeatAt },
        data: { heartbeatAt: now },
      });
      if (!count) continue;
      try {
        if (await this.resumeVideoJob(job, now)) delivered++;
      } catch (err) {
        // A download or storage hiccup: tried again on a later round (the claim runs out)
        this.logger.warn(`Could not resume video ${job.messageId}: ${(err as Error).message}`);
      }
    }
    if (delivered) this.logger.log(`Delivered ${delivered} video(s) a restart had interrupted`);
    return delivered;
  }

  private async resumeVideoJob(job: VideoJob, now: Date): Promise<boolean> {
    const tooOld = now.getTime() - job.createdAt.getTime() > VIDEO_JOB_GIVE_UP_MS;
    // Stopped before the provider accepted it: nothing is coming
    if (!job.providerJobId) {
      await this.failVideoJob(job, 'stopped before it was sent');
      return false;
    }
    const result = await this.videos!.checkJob(job.providerJobId, true);
    if (result.state === 'running') {
      if (tooOld) await this.failVideoJob(job, 'took too long');
      return false;
    }
    if (result.state === 'failed') {
      await this.failVideoJob(job, result.reason);
      return false;
    }

    const day = now.toISOString().slice(0, 10);
    let reply = job.reply;
    let file: { data: Buffer; type: string; name: string } = { data: result.data, type: result.mediaType, name: `leo-video-${day}` };
    if (job.gif) {
      try {
        file = { data: await videoToGif(result.data), type: 'image/gif', name: `leo-gif-${day}` };
      } catch {
        reply = gifFallbackReply(await this.askedText(job.conversationId, job.createdAt));
      }
    }
    const created = await this.attachments!.createGenerated(job.userId, file.data, file.type, file.name, job.prompt ?? undefined);
    const { count } = await this.prisma.message.updateMany({
      where: { id: job.messageId, model: 'video' },
      data: { content: reply, model: job.modelId ?? 'video' },
    });
    if (count) await this.attachments!.linkToMessage(job.userId, [created.id], job.messageId);
    else await this.attachments!.remove(job.userId, created.id).catch(() => undefined); // answered meanwhile
    await this.prisma.videoJob.update({ where: { messageId: job.messageId }, data: { status: count ? 'done' : 'failed' } });
    return count > 0;
  }

  /** The clip is not coming: the reply says so and the daily allowance is given back. */
  private async failVideoJob(job: VideoJob, reason: string) {
    this.logger.warn(`Video ${job.messageId} could not be resumed: ${reason.slice(0, 200)}`);
    const message = await this.prisma.message.findUnique({ where: { id: job.messageId }, select: { createdAt: true } });
    const { count } = await this.prisma.message.updateMany({
      where: { id: job.messageId, model: 'video' },
      data: { content: failedVideoReply(await this.askedText(job.conversationId, job.createdAt)), model: 'video-failed' },
    });
    if (count) await this.quota.releaseMedia(this.quota.mediaKeyFor(job.userId, 'video', message?.createdAt ?? job.createdAt)).catch(() => undefined);
    await this.prisma.videoJob.update({ where: { messageId: job.messageId }, data: { status: 'failed' } }).catch(() => undefined);
  }

  async cleanup() {
    const now = this.now().getTime();
    const [signups, tokens] = await Promise.all([
      this.prisma.pendingSignup.deleteMany({ where: { expiresAt: { lt: new Date(now - DAY) } } }),
      this.prisma.authToken.deleteMany({
        where: { OR: [{ expiresAt: { lt: new Date(now - DAY) } }, { usedAt: { lt: new Date(now - DAY) } }] },
      }),
      // Finished video jobs are only needed while the clip is being made
      this.prisma.videoJob.deleteMany({ where: { status: { not: 'running' }, createdAt: { lt: new Date(now - DAY) } } }),
    ]);
    let logs = 0;
    const retentionDays = num(process.env.LOG_RETENTION_DAYS, 365);
    if (retentionDays > 0) {
      const before = new Date(now - retentionDays * DAY);
      const [llm, video] = await Promise.all([
        this.prisma.llmRequestLog.deleteMany({ where: { createdAt: { lt: before } } }),
        this.prisma.videoGenerationLog.deleteMany({ where: { createdAt: { lt: before } } }),
      ]);
      logs = llm.count + video.count;
    }
    if (signups.count || tokens.count || logs) {
      this.logger.log(`Cleanup: ${signups.count} expired sign-up(s), ${tokens.count} old email link(s), ${logs} old log row(s)`);
    }
    return { signups: signups.count, tokens: tokens.count, logs };
  }
}
