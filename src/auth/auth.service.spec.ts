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
  createdAt: new Date(),
};

function makeService(opts: { clientId?: string; payload?: Record<string, unknown> | Error } = {}) {
  const prisma = {
    user: {
      findUnique: vi.fn().mockResolvedValue(null),
      create: vi.fn().mockImplementation(({ data }) => ({ ...baseUser, ...data })),
      update: vi.fn().mockImplementation(({ data }) => ({ ...baseUser, ...data })),
    },
  };
  const jwt = { sign: vi.fn().mockReturnValue('signed.jwt') };
  const config = { get: vi.fn((key: string) => (key === 'GOOGLE_CLIENT_ID' ? opts.clientId : undefined)) };
  const service = new AuthService(prisma as any, jwt as any, config as any);

  const verify = vi.fn().mockImplementation(async () => {
    if (opts.payload instanceof Error) throw opts.payload;
    return { getPayload: () => opts.payload };
  });
  (service as any).googleClient = { verifyIdToken: verify };
  return { service, prisma, verify };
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
