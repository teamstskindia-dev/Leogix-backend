import { ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import bcrypt from 'bcryptjs';
import { AuthService } from './auth.service.js';

const CLIENT_ID = 'test-client.apps.googleusercontent.com';

const baseUser = {
  id: 'u1',
  email: 'asha@example.com',
  name: 'Asha',
  avatarUrl: null,
  role: 'user',
  plan: 'free',
  planExpiresAt: null,
  emailVerified: false,
  createdAt: new Date(),
  tokenVersion: 0,
};

function makeService(
  opts: { clientId?: string; payload?: Record<string, unknown> | Error; nodeEnv?: string; mailConfigured?: boolean } = {},
) {
  const prisma = {
    user: {
      findUnique: vi.fn().mockResolvedValue(null),
      create: vi.fn().mockImplementation(({ data }) => ({ ...baseUser, ...data })),
      update: vi.fn().mockImplementation(({ data }) => ({ ...baseUser, ...data })),
      delete: vi.fn().mockResolvedValue({}),
    },
    authToken: { deleteMany: vi.fn().mockResolvedValue({ count: 1 }) },
    llmRequestLog: { updateMany: vi.fn().mockResolvedValue({ count: 0 }) },
    videoGenerationLog: { updateMany: vi.fn().mockResolvedValue({ count: 0 }) },
    attachment: { findMany: vi.fn().mockResolvedValue([]) },
    $transaction: vi.fn(async (ops: Promise<unknown>[]) => Promise.all(ops)),
  };
  const jwt = { sign: vi.fn().mockReturnValue('signed.jwt') };
  const config = {
    get: vi.fn((key: string) =>
      key === 'GOOGLE_CLIENT_ID'
        ? opts.clientId
        : key === 'JWT_SECRET'
          ? 'x'.repeat(40)
          : key === 'NODE_ENV'
            ? opts.nodeEnv
            : undefined,
    ),
  };
  const tokens = { issue: vi.fn().mockResolvedValue('raw-token'), consume: vi.fn() };
  const mail = {
    send: vi.fn().mockResolvedValue(true),
    appUrl: 'https://app.test',
    isConfigured: vi.fn().mockReturnValue(opts.mailConfigured ?? false),
  };
  const storage = { removeMany: vi.fn().mockResolvedValue(undefined), forget: vi.fn() };
  const service = new AuthService(prisma as any, jwt as any, config as any, tokens as any, mail as any, storage as any);

  const verify = vi.fn().mockImplementation(async () => {
    if (opts.payload instanceof Error) throw opts.payload;
    return { getPayload: () => opts.payload };
  });
  (service as any).googleClient = { verifyIdToken: verify };
  return { service, prisma, verify, jwt, tokens, mail, storage };
}

const googlePayload = {
  sub: 'google-123',
  email: 'Asha@Example.com',
  email_verified: true,
  name: 'Asha G',
  picture: 'https://example.com/a.png',
};

describe('AuthService.googleLogin', () => {
  it('fails clearly when GOOGLE_CLIENT_ID is not configured', async () => {
    const { service } = makeService({ payload: googlePayload });
    await expect(service.googleLogin('tok')).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('verifies the token against our client id', async () => {
    const { service, verify } = makeService({ clientId: CLIENT_ID, payload: googlePayload });
    await service.googleLogin('tok');
    expect(verify).toHaveBeenCalledWith({ idToken: 'tok', audience: CLIENT_ID });
  });

  it('rejects invalid tokens', async () => {
    const { service } = makeService({ clientId: CLIENT_ID, payload: new Error('bad signature') });
    await expect(service.googleLogin('tok')).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('rejects Google accounts with an unverified email', async () => {
    const { service } = makeService({ clientId: CLIENT_ID, payload: { ...googlePayload, email_verified: false } });
    await expect(service.googleLogin('tok')).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('creates a new verified user with a lowercased email and no password', async () => {
    const { service, prisma } = makeService({ clientId: CLIENT_ID, payload: googlePayload });
    const result = await service.googleLogin('tok');
    const data = prisma.user.create.mock.calls[0][0].data;
    expect(data).toMatchObject({ email: 'asha@example.com', googleId: 'google-123', emailVerified: true });
    expect(data.password).toBeUndefined();
    expect(result.accessToken).toBe('signed.jwt');
  });

  it('logs in a returning Google user without creating anything', async () => {
    const { service, prisma } = makeService({ clientId: CLIENT_ID, payload: googlePayload });
    prisma.user.findUnique.mockResolvedValueOnce({ ...baseUser, googleId: 'google-123' });
    await service.googleLogin('tok');
    expect(prisma.user.create).not.toHaveBeenCalled();
    expect(prisma.user.update).not.toHaveBeenCalled();
  });

  it('links Google to an unverified password account and drops the unverified password', async () => {
    const { service, prisma } = makeService({ clientId: CLIENT_ID, payload: googlePayload });
    prisma.user.findUnique
      .mockResolvedValueOnce(null) // by googleId
      .mockResolvedValueOnce({ ...baseUser, password: 'hash', googleId: null, emailVerified: false });
    await service.googleLogin('tok');
    const data = prisma.user.update.mock.calls[0][0].data;
    expect(data).toMatchObject({ googleId: 'google-123', emailVerified: true, password: null });
  });

  it('keeps the password when the account email was already verified', async () => {
    const { service, prisma } = makeService({ clientId: CLIENT_ID, payload: googlePayload });
    prisma.user.findUnique
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ ...baseUser, password: 'hash', googleId: null, emailVerified: true });
    await service.googleLogin('tok');
    expect(prisma.user.update.mock.calls[0][0].data).not.toHaveProperty('password');
  });
});

describe('AuthService.login', () => {
  it('tells Google-only users to continue with Google', async () => {
    const { service, prisma } = makeService();
    prisma.user.findUnique.mockResolvedValue({ ...baseUser, password: null, googleId: 'g' });
    await expect(service.login({ email: baseUser.email, password: 'whatever1' })).rejects.toThrow(
      /continue with Google/,
    );
  });

  it('logs in with the correct password', async () => {
    const { service, prisma } = makeService();
    prisma.user.findUnique.mockResolvedValue({ ...baseUser, password: await bcrypt.hash('secret123', 4) });
    const result = await service.login({ email: baseUser.email, password: 'secret123' });
    expect(result.user.email).toBe(baseUser.email);
  });
});

describe('AuthService sessions and account recovery', () => {
  it('puts the token version into every JWT and never exposes it to the client', async () => {
    const { service, prisma, jwt } = makeService();
    prisma.user.findUnique.mockResolvedValue({ ...baseUser, tokenVersion: 3, password: await bcrypt.hash('secret123', 4) });
    const result = await service.login({ email: baseUser.email, password: 'secret123' });
    expect(jwt.sign.mock.calls[0][0]).toMatchObject({ sub: 'u1', tv: 3 });
    expect(result.user).not.toHaveProperty('tokenVersion');
    expect(result.user).not.toHaveProperty('password');
  });

  it('rejects tokens minted before the last token-version bump', async () => {
    const { service, prisma } = makeService();
    prisma.user.findUnique.mockResolvedValue({ ...baseUser, tokenVersion: 2 });
    await expect(service.validateUser('u1', 1)).rejects.toBeInstanceOf(UnauthorizedException);
    await expect(service.validateUser('u1', 2)).resolves.toMatchObject({ id: 'u1' });
  });

  it('forgot-password answers the same for unknown emails and sends nothing', async () => {
    const { service, prisma, mail } = makeService();
    prisma.user.findUnique.mockResolvedValue(null);
    await expect(service.forgotPassword('nobody@example.com')).resolves.toEqual({ ok: true });
    expect(mail.send).not.toHaveBeenCalled();
  });

  it('forgot-password emails a single-use reset link to existing users', async () => {
    const { service, prisma, mail, tokens } = makeService();
    prisma.user.findUnique.mockResolvedValue({ id: 'u1', email: baseUser.email });
    await expect(service.forgotPassword(baseUser.email)).resolves.toEqual({ ok: true });
    expect(tokens.issue).toHaveBeenCalledWith('u1', 'password_reset');
    expect(mail.send.mock.calls[0][0]).toMatchObject({ to: baseUser.email, devLink: 'https://app.test/reset-password?token=raw-token' });
  });

  it('turns off email sign-up and password reset in production until a mail provider is set', async () => {
    const { service, prisma, mail } = makeService({ nodeEnv: 'production' });
    expect(service.emailAuthAvailable()).toBe(false);
    await expect(service.startSignup({ email: 'new@example.com', password: 'secret123' } as any)).rejects.toThrow(/Google/);
    await expect(service.forgotPassword(baseUser.email)).rejects.toThrow(/Google/);
    expect(prisma.user.findUnique).not.toHaveBeenCalled();
    expect(mail.send).not.toHaveBeenCalled();
    expect(makeService({ nodeEnv: 'production', mailConfigured: true }).service.emailAuthAvailable()).toBe(true);
  });

  it('reset-password sets the new password, verifies the email and signs out other devices', async () => {
    const { service, prisma, tokens } = makeService();
    tokens.consume.mockResolvedValue('u1');
    const result = await service.resetPassword('raw-token', 'newpassword1');
    const data = prisma.user.update.mock.calls[0][0].data;
    expect(await bcrypt.compare('newpassword1', data.password)).toBe(true);
    expect(data).toMatchObject({ emailVerified: true, tokenVersion: { increment: 1 } });
    expect(result.accessToken).toBe('signed.jwt');
  });

  it('logout-everywhere bumps the token version', async () => {
    const { service, prisma } = makeService();
    await service.logoutEverywhere('u1');
    expect(prisma.user.update.mock.calls[0][0]).toEqual({ where: { id: 'u1' }, data: { tokenVersion: { increment: 1 } } });
  });

  it('deletes the account only with the typed confirmation, and unlinks analytics', async () => {
    const { service, prisma } = makeService();
    await expect(service.deleteAccount('u1', 'delete')).rejects.toThrow(/DELETE/);
    expect(prisma.user.delete).not.toHaveBeenCalled();
    await service.deleteAccount('u1', 'DELETE');
    expect(prisma.llmRequestLog.updateMany).toHaveBeenCalledWith({ where: { userId: 'u1' }, data: { userId: null, conversationId: null } });
    expect(prisma.user.delete).toHaveBeenCalledWith({ where: { id: 'u1' } });
  });

  it('deleting the account removes its files from storage and its prompts from the video logs', async () => {
    const { service, prisma, storage } = makeService();
    prisma.attachment.findMany.mockResolvedValue([{ storagePath: 'u1/a.png' }, { storagePath: 'u1/generated/b.mp4' }]);
    await service.deleteAccount('u1', 'DELETE');
    expect(prisma.videoGenerationLog.updateMany).toHaveBeenCalledWith({
      where: { userId: 'u1' },
      data: { userId: null, conversationId: null, messageId: null, prompt: null },
    });
    expect(storage.removeMany).toHaveBeenCalledWith(['u1/a.png', 'u1/generated/b.mp4']);
  });
});

describe('AuthService never leaks secrets', () => {
  it.each(['login', 'google'])('%s responses contain only public user fields', async (flow) => {
    const { service, prisma } = makeService({ clientId: CLIENT_ID, payload: googlePayload });
    const dbRow = { ...baseUser, password: await bcrypt.hash('secret123', 4), googleId: 'google-123', tokenVersion: 0 };
    prisma.user.findUnique.mockResolvedValue(dbRow);
    const result = flow === 'login' ? await service.login({ email: baseUser.email, password: 'secret123' }) : await service.googleLogin('tok');
    expect(Object.keys(result.user).sort()).toEqual(
      ['avatarUrl', 'createdAt', 'email', 'emailVerified', 'id', 'name', 'plan', 'planExpiresAt', 'role'].sort(),
    );
  });
});

describe('AuthService sign-up with email code', () => {
  // In-memory pending sign-ups table
  function withPending() {
    const ctx = makeService();
    const rows = new Map<string, any>();
    const p: any = ctx.prisma;
    p.user.findUnique.mockResolvedValue(null);
    p.pendingSignup = {
      upsert: vi.fn(async ({ where, create, update }: any) =>
        rows.set(where.email, rows.has(where.email) ? { ...rows.get(where.email), ...update } : { ...create }),
      ),
      findUnique: vi.fn(async ({ where }: any) => rows.get(where.email) ?? null),
      update: vi.fn(async ({ where, data }: any) => Object.assign(rows.get(where.email), data)),
      delete: vi.fn(async ({ where }: any) => rows.delete(where.email)),
    };
    p.$transaction = vi.fn(async (fn: any) => fn(p));
    const sentCode = () => (ctx.mail.send.mock.calls.at(-1)![0] as { devCode: string }).devCode;
    return { ...ctx, rows, sentCode };
  }
  const dto = { email: 'new@example.com', password: 'longpassword1', name: 'New' };

  it('does not create an account on sign-up; it emails a 6-digit code instead', async () => {
    const { service, prisma, rows, sentCode, mail } = withPending();
    await expect(service.startSignup(dto)).resolves.toEqual({ pending: true, email: dto.email });
    expect(prisma.user.create).not.toHaveBeenCalled();
    expect(sentCode()).toMatch(/^\d{6}$/);
    expect(mail.send.mock.calls[0][0].to).toBe(dto.email);
    // Neither the code nor the password is stored in plain text
    const row = rows.get(dto.email);
    expect(JSON.stringify(row)).not.toContain(sentCode());
    expect(row.passwordHash).not.toBe(dto.password);
  });

  it('refuses to start a sign-up for an existing account', async () => {
    const { service, prisma } = withPending();
    prisma.user.findUnique.mockResolvedValue({ id: 'u1' });
    await expect(service.startSignup(dto)).rejects.toThrow(/already exists/);
  });

  it('creates a verified account only with the right code, and logs the user in', async () => {
    const { service, prisma, rows, sentCode } = withPending();
    await service.startSignup(dto);
    const wrong = sentCode() === '000000' ? '111111' : '000000';
    await expect(service.verifySignup(dto.email, wrong)).rejects.toThrow(/incorrect or has expired/);
    expect(prisma.user.create).not.toHaveBeenCalled();

    const session = await service.verifySignup(dto.email, sentCode());
    const created = prisma.user.create.mock.calls[0][0].data;
    expect(created).toMatchObject({ email: dto.email, emailVerified: true });
    expect(await bcrypt.compare(dto.password, created.password)).toBe(true);
    expect(session.accessToken).toBe('signed.jwt');
    expect(rows.has(dto.email)).toBe(false);
  });

  it('cancels the sign-up after 5 wrong codes', async () => {
    const { service, rows, sentCode } = withPending();
    await service.startSignup(dto);
    const wrong = sentCode() === '000000' ? '111111' : '000000';
    for (let i = 0; i < 4; i++) await expect(service.verifySignup(dto.email, wrong)).rejects.toThrow(/incorrect/);
    await expect(service.verifySignup(dto.email, wrong)).rejects.toThrow(/Too many/);
    expect(rows.has(dto.email)).toBe(false);
    await expect(service.verifySignup(dto.email, sentCode())).rejects.toThrow(/incorrect or has expired/);
  });

  it('rejects an expired code', async () => {
    const { service, rows, sentCode } = withPending();
    await service.startSignup(dto);
    rows.get(dto.email).expiresAt = new Date(Date.now() - 1000);
    await expect(service.verifySignup(dto.email, sentCode())).rejects.toThrow(/expired/);
  });

  it('resend issues a new code (old one stops working) after a short cooldown', async () => {
    const { service, rows, sentCode } = withPending();
    await service.startSignup(dto);
    const first = sentCode();
    await expect(service.resendSignupCode(dto.email)).rejects.toThrow(/wait/);
    rows.get(dto.email).lastSentAt = new Date(Date.now() - 60_000);
    await service.resendSignupCode(dto.email);
    const second = sentCode();
    if (first !== second) await expect(service.verifySignup(dto.email, first)).rejects.toThrow(/incorrect/);
    await expect(service.verifySignup(dto.email, second)).resolves.toMatchObject({ accessToken: 'signed.jwt' });
  });

  it('resend gives the same answer when nothing is pending', async () => {
    const { service, mail } = withPending();
    await expect(service.resendSignupCode('nobody@example.com')).resolves.toEqual({ ok: true });
    expect(mail.send).not.toHaveBeenCalled();
  });
});
