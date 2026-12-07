import { MaintenanceService } from './maintenance.service.js';

const NOW = new Date('2026-10-10T12:00:00Z');
const MIN = 60_000;

function make(lost: { id: string; createdAt: Date; userId: string | null }[], alreadyHandled = new Set<string>()) {
  const prisma: any = {
    message: {
      findMany: vi.fn().mockResolvedValue(
        lost.map((m) => ({ id: m.id, conversationId: 'c1', createdAt: m.createdAt, content: '…', conversation: { userId: m.userId } })),
      ),
      findFirst: vi.fn().mockResolvedValue({ content: 'ek video bana do' }),
      updateMany: vi.fn(async ({ where }: any) => ({ count: alreadyHandled.has(where.id) ? 0 : 1 })),
    },
    pendingSignup: { deleteMany: vi.fn().mockResolvedValue({ count: 2 }) },
    authToken: { deleteMany: vi.fn().mockResolvedValue({ count: 3 }) },
    llmRequestLog: { deleteMany: vi.fn().mockResolvedValue({ count: 4 }) },
    videoGenerationLog: { deleteMany: vi.fn().mockResolvedValue({ count: 1 }) },
    videoJob: { deleteMany: vi.fn().mockResolvedValue({ count: 0 }) },
  };
  const quota: any = {
    mediaKeyFor: vi.fn((userId: string, kind: string, date: Date) => `${kind}:user:${userId}:${date.toISOString().slice(0, 10)}`),
    releaseMedia: vi.fn().mockResolvedValue(undefined),
  };
  const service = new MaintenanceService(prisma, quota);
  service.now = () => NOW;
  return { service, prisma, quota };
}

describe('MaintenanceService', () => {
  it('answers lost videos with an apology in the user language and gives their allowance back', async () => {
    const createdAt = new Date(NOW.getTime() - 30 * MIN);
    const { service, prisma, quota } = make([{ id: 'm1', createdAt, userId: 'u1' }]);
    expect(await service.recoverLostVideos()).toBe(1);

    // Only placeholders older than the slowest clip, still without a file
    const where = prisma.message.findMany.mock.calls[0][0].where;
    expect(where).toMatchObject({ role: 'assistant', model: 'video', attachments: { none: {} } });
    expect(where.createdAt.lt.getTime()).toBe(NOW.getTime() - 20 * MIN);

    const update = prisma.message.updateMany.mock.calls[0][0];
    expect(update.where).toEqual({ id: 'm1', model: 'video' });
    expect(update.data.model).toBe('video-failed');
    expect(update.data.content).toMatch(/video nahi ban paaya/);
    expect(quota.releaseMedia).toHaveBeenCalledWith('video:user:u1:2026-10-10');
  });

  it('does not give the allowance back twice when another instance got there first', async () => {
    const { service, quota } = make([{ id: 'm1', createdAt: new Date(0), userId: 'u1' }], new Set(['m1']));
    expect(await service.recoverLostVideos()).toBe(0);
    expect(quota.releaseMedia).not.toHaveBeenCalled();
  });

  it('deletes expired sign-ups, old email links and logs past the retention period', async () => {
    const { service, prisma } = make([]);
    const original = process.env.LOG_RETENTION_DAYS;
    process.env.LOG_RETENTION_DAYS = '30';
    try {
      expect(await service.cleanup()).toEqual({ signups: 2, tokens: 3, logs: 5 });
      expect(prisma.llmRequestLog.deleteMany.mock.calls[0][0].where.createdAt.lt).toEqual(new Date(NOW.getTime() - 30 * 24 * 60 * MIN));

      process.env.LOG_RETENTION_DAYS = '0';
      prisma.llmRequestLog.deleteMany.mockClear();
      expect((await service.cleanup()).logs).toBe(0);
      expect(prisma.llmRequestLog.deleteMany).not.toHaveBeenCalled();
    } finally {
      if (original === undefined) delete process.env.LOG_RETENTION_DAYS;
      else process.env.LOG_RETENTION_DAYS = original;
    }
  });

  it('never gives up a video the provider may still deliver (it is resumed instead)', async () => {
    const { service, prisma } = make([]);
    await service.recoverLostVideos();
    expect(prisma.message.findMany.mock.calls[0][0].where.NOT).toEqual({ videoJob: { is: { status: 'running' } } });
  });

  describe('resuming videos a restart interrupted', () => {
    const job = (over: Record<string, unknown> = {}) => ({
      messageId: 'm1',
      userId: 'u1',
      conversationId: 'c1',
      providerJobId: 'job-1',
      modelId: 'google/veo-3.1-lite',
      seconds: 8,
      gif: false,
      prompt: 'rain and chai',
      reply: "Here's your video!",
      status: 'running',
      heartbeatAt: new Date(NOW.getTime() - 5 * MIN),
      createdAt: new Date(NOW.getTime() - 6 * MIN),
      ...over,
    });

    function makeResume(jobs: any[], check: any, claimed = true) {
      const { prisma, quota } = make([]);
      prisma.videoJob = {
        findMany: vi.fn().mockResolvedValue(jobs),
        updateMany: vi.fn().mockResolvedValue({ count: claimed ? 1 : 0 }),
        update: vi.fn().mockResolvedValue({}),
      };
      prisma.message.findUnique = vi.fn().mockResolvedValue({ createdAt: new Date(NOW.getTime() - 6 * MIN) });
      const videos: any = { checkJob: vi.fn().mockResolvedValue(check) };
      const attachments: any = {
        createGenerated: vi.fn().mockResolvedValue({ id: 'att-1' }),
        linkToMessage: vi.fn().mockResolvedValue(undefined),
        remove: vi.fn().mockResolvedValue(undefined),
      };
      const service = new MaintenanceService(prisma, quota, videos, attachments);
      service.now = () => NOW;
      return { service, prisma, quota, videos, attachments };
    }

    it('delivers a clip the provider finished while the server was down', async () => {
      const { service, prisma, videos, attachments, quota } = makeResume([job()], { state: 'done', data: Buffer.from('v'), mediaType: 'video/mp4' });
      expect(await service.resumeVideoJobs()).toBe(1);
      // Only jobs nobody has touched for a few minutes
      expect(prisma.videoJob.findMany.mock.calls[0][0].where.heartbeatAt.lt.getTime()).toBe(NOW.getTime() - 3 * MIN);
      expect(videos.checkJob).toHaveBeenCalledWith('job-1', true);
      expect(attachments.createGenerated).toHaveBeenCalledWith('u1', Buffer.from('v'), 'video/mp4', 'leo-video-2026-10-10', 'rain and chai');
      expect(prisma.message.updateMany).toHaveBeenCalledWith({ where: { id: 'm1', model: 'video' }, data: { content: "Here's your video!", model: 'google/veo-3.1-lite' } });
      expect(attachments.linkToMessage).toHaveBeenCalledWith('u1', ['att-1'], 'm1');
      expect(prisma.videoJob.update).toHaveBeenCalledWith({ where: { messageId: 'm1' }, data: { status: 'done' } });
      expect(quota.releaseMedia).not.toHaveBeenCalled();
    });

    it('leaves a clip that is still being made for the next round', async () => {
      const { service, prisma, attachments } = makeResume([job()], { state: 'running' });
      expect(await service.resumeVideoJobs()).toBe(0);
      expect(attachments.createGenerated).not.toHaveBeenCalled();
      expect(prisma.message.updateMany).not.toHaveBeenCalled();
    });

    it('a job another instance claimed first is skipped', async () => {
      const { service, videos } = makeResume([job()], { state: 'done', data: Buffer.from('v'), mediaType: 'video/mp4' }, false);
      expect(await service.resumeVideoJobs()).toBe(0);
      expect(videos.checkJob).not.toHaveBeenCalled();
    });

    it('a job the provider failed (or never got) is answered with an apology and the allowance back', async () => {
      for (const [j, check] of [[job(), { state: 'failed', reason: 'expired' }], [job({ providerJobId: null }), undefined]] as const) {
        const { service, prisma, quota } = makeResume([j], check);
        await service.resumeVideoJobs();
        expect(prisma.message.updateMany.mock.calls[0][0].data.model).toBe('video-failed');
        expect(quota.releaseMedia).toHaveBeenCalledWith('video:user:u1:2026-10-10');
        expect(prisma.videoJob.update).toHaveBeenCalledWith({ where: { messageId: 'm1' }, data: { status: 'failed' } });
      }
    });

    it('gives up on a clip still not ready after half an hour', async () => {
      const { service, prisma } = makeResume([job({ createdAt: new Date(NOW.getTime() - 31 * MIN) })], { state: 'running' });
      await service.resumeVideoJobs();
      expect(prisma.message.updateMany.mock.calls[0][0].data.model).toBe('video-failed');
    });
  });
});
