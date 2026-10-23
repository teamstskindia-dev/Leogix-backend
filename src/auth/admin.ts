import { CanActivate, ExecutionContext, ForbiddenException, Injectable } from '@nestjs/common';
import type { AuthenticatedRequest } from './authenticated-request.js';

// Accounts that are always admins. ADMIN_EMAILS (comma-separated) replaces this list when set.
const DEFAULT_ADMIN_EMAILS = 'teams.tskindia@gmail.com';

export function isAdminEmail(email: string): boolean {
  const list = (process.env.ADMIN_EMAILS ?? DEFAULT_ADMIN_EMAILS)
    .split(',')
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
  return list.includes(email.trim().toLowerCase());
}

/**
 * The role the app uses. An admin email only counts once it is verified (email code or Google),
 * so nobody can become admin by creating an unverified account with that address.
 */
export function effectiveRole(user: { email: string; role: string; emailVerified: boolean }): string {
  if (user.role === 'admin') return 'admin';
  return user.emailVerified && isAdminEmail(user.email) ? 'admin' : user.role;
}

/** Use after JwtAuthGuard: only admins get through. */
@Injectable()
export class AdminGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<AuthenticatedRequest>();
    if (req.user?.role !== 'admin') throw new ForbiddenException('Admins only');
    return true;
  }
}
