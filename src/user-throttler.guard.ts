import { Injectable } from '@nestjs/common';
import { ThrottlerGuard } from '@nestjs/throttler';

/**
 * The account a request's login token is for (its "sub"), read without checking the signature:
 * only used to count requests per user. A made-up token gets its own count but is then rejected
 * by the login check, so it can't be used to do anything.
 */
export function tokenSubject(authorization: unknown): string | undefined {
  if (typeof authorization !== 'string') return undefined;
  const token = /^Bearer\s+(\S+)$/i.exec(authorization.trim())?.[1];
  const payload = token?.split('.')[1];
  if (!payload) return undefined;
  try {
    const sub = (JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { sub?: unknown }).sub;
    return typeof sub === 'string' && sub.length > 0 && sub.length <= 64 ? sub : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Rate limits per signed-in user, and per IP only for guests. Every request reaches the backend
 * through the Next.js server, so without PROXY_SECRET all users share that server's IP: per-IP
 * limits then applied to everyone together, and a few busy users made chats fail to open (429).
 */
@Injectable()
export class UserThrottlerGuard extends ThrottlerGuard {
  protected async getTracker(req: Record<string, any>): Promise<string> {
    const user = tokenSubject(req.headers?.authorization);
    return user ? `user:${user}` : String(req.ip ?? 'unknown');
  }
}
