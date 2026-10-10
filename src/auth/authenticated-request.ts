import type { Request } from 'express';

export interface AuthUser {
  id: string;
  email: string;
  name: string | null;
  avatarUrl: string | null;
  role: string;
  plan: string;
  planExpiresAt: Date | null;
  emailVerified: boolean;
  createdAt: Date;
}

export interface AuthenticatedRequest extends Request {
  user?: AuthUser;
}
