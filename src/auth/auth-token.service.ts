import { BadRequestException, Injectable } from '@nestjs/common';
import { createHash, randomBytes } from 'node:crypto';
import { PrismaService } from '../prisma/prisma.service.js';

export type AuthTokenType = 'password_reset' | 'email_verify';

const TTL_MS: Record<AuthTokenType, number> = {
  password_reset: 30 * 60 * 1000, // 30 minutes
  email_verify: 48 * 60 * 60 * 1000, // 48 hours
};

const hash = (raw: string) => createHash('sha256').update(raw).digest('hex');

/** Single-use, expiring tokens for emailed links. Only hashes are stored. */
@Injectable()
export class AuthTokenService {
  constructor(private readonly prisma: PrismaService) {}

  /** Issues a new token and invalidates any earlier unused one of the same type. */
  async issue(userId: string, type: AuthTokenType): Promise<string> {
    const raw = randomBytes(32).toString('base64url');
    await this.prisma.$transaction([
      this.prisma.authToken.deleteMany({ where: { userId, type, usedAt: null } }),
      this.prisma.authToken.create({
        data: { userId, type, tokenHash: hash(raw), expiresAt: new Date(Date.now() + TTL_MS[type]) },
      }),
    ]);
    return raw;
  }

  /** Marks the token used and returns its user id; throws for unknown / expired / reused tokens. */
  async consume(raw: string, type: AuthTokenType): Promise<string> {
    const invalid = new BadRequestException('This link is invalid or has expired. Please request a new one.');
    if (!raw || raw.length > 200) throw invalid;

    const token = await this.prisma.authToken.findUnique({ where: { tokenHash: hash(raw) } });
    if (!token || token.type !== type || token.usedAt || token.expiresAt < new Date()) throw invalid;

    // Conditional update makes concurrent double-use impossible
    const { count } = await this.prisma.authToken.updateMany({
      where: { id: token.id, usedAt: null },
      data: { usedAt: new Date() },
    });
    if (count === 0) throw invalid;
    return token.userId;
  }
}
