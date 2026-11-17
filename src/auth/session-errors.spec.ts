import { describe, expect, it, vi } from 'vitest';
import { NotFoundException, ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import { OptionalJwtAuthGuard } from './jwt-auth.guard.js';
import { JwtStrategy } from './jwt.strategy.js';
import { tokenSubject } from '../user-throttler.guard.js';

const contextWith = (authorization?: string) =>
  ({ switchToHttp: () => ({ getRequest: () => ({ headers: authorization ? { authorization } : {} }) }) }) as any;

describe('a signed-in user is never silently treated as a guest (their chat would not be saved)', () => {
  const guard = new OptionalJwtAuthGuard();

  it('no token: a guest', () => {
    expect(guard.handleRequest(null, false, undefined, contextWith())).toBeNull();
  });

  it('a valid token: the user', () => {
    const user = { id: 'u-1' };
    expect(guard.handleRequest(null, user, undefined, contextWith('Bearer x.y.z'))).toBe(user);
  });

  it('an expired or bad token: 401, so the page asks to log in again', () => {
    expect(() => guard.handleRequest(null, false, new Error('jwt expired'), contextWith('Bearer x.y.z'))).toThrow(UnauthorizedException);
  });

  it('the database not answering: 503 (try again), not a guest and not a logout', () => {
    expect(() => guard.handleRequest(new ServiceUnavailableException(), false, undefined, contextWith('Bearer x.y.z'))).toThrow(ServiceUnavailableException);
  });
});

describe('checking the session', () => {
  const strategy = (validateUser: ReturnType<typeof vi.fn>) =>
    new JwtStrategy({ get: () => 'x'.repeat(40) } as any, { validateUser } as any);

  it('a deleted account or an old token version ends the session (401)', async () => {
    await expect(strategy(vi.fn().mockRejectedValue(new NotFoundException())).validate({ sub: 'u', email: 'e' })).rejects.toBeInstanceOf(UnauthorizedException);
    await expect(strategy(vi.fn().mockRejectedValue(new UnauthorizedException())).validate({ sub: 'u', email: 'e' })).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('a database timeout is 503, so the user is not signed out and their chats stay visible', async () => {
    const timeout = Object.assign(new Error('Timed out fetching a new connection from the connection pool'), { code: 'P2024' });
    await expect(strategy(vi.fn().mockRejectedValue(timeout)).validate({ sub: 'u', email: 'e' })).rejects.toBeInstanceOf(ServiceUnavailableException);
  });
});

describe('rate limits count per user', () => {
  const token = (payload: object) => `Bearer h.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.s`;

  it("reads the account from the login token, so users don't share one limit behind the proxy", () => {
    expect(tokenSubject(token({ sub: 'user-123' }))).toBe('user-123');
  });

  it.each([undefined, '', 'Basic abc', 'Bearer not-a-jwt', token({ sub: 5 }), token({})])('no account in %s: counted by IP', (header) => {
    expect(tokenSubject(header)).toBeUndefined();
  });
});
