import {
  Injectable,
  ConflictException,
  UnauthorizedException,
  NotFoundException,
  ServiceUnavailableException,
  BadRequestException,
  Logger,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { OAuth2Client, type TokenPayload } from 'google-auth-library';
import bcrypt from 'bcryptjs';
import { createHmac, randomInt, timingSafeEqual } from 'node:crypto';
import { PrismaService } from '../prisma/prisma.service.js';
import { RegisterDto } from './dto/register.dto.js';
import { LoginDto } from './dto/login.dto.js';
import { AuthTokenService } from './auth-token.service.js';
import { MailService, actionEmail, codeEmail } from '../mail/mail.service.js';
import { getJwtSecret } from './jwt-secret.js';
import { effectiveRole } from './admin.js';
import { StorageService } from '../uploads/storage.service.js';

// Sign-up email codes
const SIGNUP_CODE_TTL_MS = 10 * 60 * 1000; // 10 minutes
const SIGNUP_MAX_ATTEMPTS = 5;
const SIGNUP_RESEND_COOLDOWN_MS = 30 * 1000;

const SAFE_USER_SELECT = {
  id: true,
  email: true,
  name: true,
  avatarUrl: true,
  role: true,
  plan: true,
  planExpiresAt: true,
  emailVerified: true,
  createdAt: true,
  tokenVersion: true,
} as const;

type SessionUser = {
  id: string;
  email: string;
  name: string | null;
  avatarUrl: string | null;
  role: string;
  plan: string;
  planExpiresAt: Date | null;
  emailVerified: boolean;
  createdAt: Date;
  tokenVersion: number;
};

/** What the client is allowed to see about the signed-in user. */
export type PublicUser = Omit<SessionUser, 'tokenVersion'>;

// Explicit allow-list: callers may pass a full DB row (with password hash, googleId...), and
// none of that must ever reach the client.
const toPublicUser = (user: SessionUser): PublicUser => {
  const isExpiredPro =
    user.plan === 'pro' &&
    user.planExpiresAt &&
    new Date(user.planExpiresAt).getTime() < Date.now();

  return {
    id: user.id,
    email: user.email,
    name: user.name,
    avatarUrl: user.avatarUrl,
    role: effectiveRole(user),
    plan: isExpiredPro ? 'free' : user.plan,
    planExpiresAt: user.planExpiresAt,
    emailVerified: user.emailVerified,
    createdAt: user.createdAt,
  };
};

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);
  private readonly googleClient = new OAuth2Client();

  constructor(
    private readonly prisma: PrismaService,
    private readonly jwtService: JwtService,
    private readonly config: ConfigService,
    private readonly tokens: AuthTokenService,
    private readonly mail: MailService,
    // Deleting the account also deletes the user's files from storage
    @Optional() private readonly storage?: StorageService,
  ) {}

  private toSession(user: SessionUser) {
    const publicUser = toPublicUser(user);
    const accessToken = this.jwtService.sign({
      sub: user.id,
      email: user.email,
      role: publicUser.role,
      plan: publicUser.plan,
      // Token version: bumping it on the user invalidates every JWT issued before
      tv: user.tokenVersion,
    });
    return { user: publicUser, accessToken, token: accessToken };
  }

  // Powers the email-first "Log in or sign up" screen: decides which next step to show
  async checkEmail(email: string) {
    const user = await this.prisma.user.findUnique({
      where: { email },
      select: { password: true, googleId: true },
    });
    if (!user) return { exists: false, methods: [] as string[] };

    const methods: string[] = [];
    if (user.password) methods.push('password');
    if (user.googleId) methods.push('google');
    return { exists: true, methods };
  }

  // ---------- Sign-up with email code (like ChatGPT) ----------
  // 1. startSignup: validate, store the sign-up as "pending", email a 6-digit code.
  // 2. verifySignup: correct code -> the account is created (email already verified).
  // No account exists until the code is confirmed, so a fake or someone else's email can't be used.

  /** Codes are kept as an HMAC keyed with the server secret, bound to the email. */
  private hashSignupCode(email: string, code: string) {
    return createHmac('sha256', getJwtSecret(this.config)).update(`signup:${email}:${code}`).digest('hex');
  }

  private async sendSignupCode(email: string, code: string) {
    const { html, text } = codeEmail({
      heading: 'Your Ask Leo verification code',
      body: 'Enter this code to finish creating your Ask Leo account. It expires in 10 minutes.',
      code,
      footer: "If you didn't try to sign up, you can ignore this email.",
    });
    await this.mail.send({ to: email, subject: `${code} is your Ask Leo code`, html, text, devCode: code });
  }

  private newCode() {
    return String(randomInt(0, 1_000_000)).padStart(6, '0');
  }

  /** Email sign-up / password reset need a mail provider in production (dev prints codes to the console). */
  emailAuthAvailable() {
    return this.mail.isConfigured() || this.config.get<string>('NODE_ENV') !== 'production';
  }

  private assertEmailAuth() {
    if (!this.emailAuthAvailable()) {
      throw new ServiceUnavailableException("Email sign-up isn't available yet. Please continue with Google.");
    }
  }

  async startSignup(dto: RegisterDto) {
    this.assertEmailAuth();
    const existing = await this.prisma.user.findUnique({ where: { email: dto.email }, select: { id: true } });
    if (existing) {
      throw new ConflictException('An account with this email already exists');
    }

    const code = this.newCode();
    const now = new Date();
    const data = {
      name: dto.name || dto.email.split('@')[0],
      passwordHash: await bcrypt.hash(dto.password, 12),
      codeHash: this.hashSignupCode(dto.email, code),
      attempts: 0,
      expiresAt: new Date(now.getTime() + SIGNUP_CODE_TTL_MS),
      lastSentAt: now,
    };
    // Starting again (e.g. after a typo) replaces the earlier pending sign-up and its code
    await this.prisma.pendingSignup.upsert({
      where: { email: dto.email },
      create: { email: dto.email, ...data },
      update: data,
    });
    await this.sendSignupCode(dto.email, code);
    return { pending: true, email: dto.email };
  }

  async resendSignupCode(email: string) {
    this.assertEmailAuth();
    const pending = await this.prisma.pendingSignup.findUnique({ where: { email } });
    // Same answer whether or not a sign-up is pending
    if (!pending) return { ok: true };
    if (Date.now() - pending.lastSentAt.getTime() < SIGNUP_RESEND_COOLDOWN_MS) {
      throw new BadRequestException('Please wait a few seconds before requesting another code.');
    }
    const code = this.newCode();
    const now = new Date();
    await this.prisma.pendingSignup.update({
      where: { email },
      data: {
        codeHash: this.hashSignupCode(email, code),
        attempts: 0,
        expiresAt: new Date(now.getTime() + SIGNUP_CODE_TTL_MS),
        lastSentAt: now,
      },
    });
    await this.sendSignupCode(email, code);
    return { ok: true };
  }

  async verifySignup(email: string, code: string) {
    const invalid = new BadRequestException('That code is incorrect or has expired. Check the code or request a new one.');
    const pending = await this.prisma.pendingSignup.findUnique({ where: { email } });
    if (!pending || pending.expiresAt < new Date()) throw invalid;

    if (pending.attempts >= SIGNUP_MAX_ATTEMPTS) {
      await this.prisma.pendingSignup.delete({ where: { email } }).catch(() => undefined);
      throw new BadRequestException('Too many incorrect codes. Please start signing up again.');
    }

    const expected = Buffer.from(this.hashSignupCode(email, code.trim()), 'hex');
    const actual = Buffer.from(pending.codeHash, 'hex');
    if (!/^\d{6}$/.test(code.trim()) || expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
      const attempts = pending.attempts + 1;
      if (attempts >= SIGNUP_MAX_ATTEMPTS) {
        await this.prisma.pendingSignup.delete({ where: { email } }).catch(() => undefined);
        throw new BadRequestException('Too many incorrect codes. Please start signing up again.');
      }
      await this.prisma.pendingSignup.update({ where: { email }, data: { attempts } });
      throw invalid;
    }

    let user: SessionUser;
    try {
      user = await this.prisma.$transaction(async (tx) => {
        const created = await tx.user.create({
          data: { email, password: pending.passwordHash, name: pending.name, emailVerified: true },
          select: SAFE_USER_SELECT,
        });
        await tx.pendingSignup.delete({ where: { email } });
        return created;
      });
    } catch (err: any) {
      // Someone (e.g. Google sign-in) created this account in the meantime
      if (err?.code === 'P2002') {
        await this.prisma.pendingSignup.delete({ where: { email } }).catch(() => undefined);
        throw new ConflictException('An account with this email already exists');
      }
      throw err;
    }
    return this.toSession(user);
  }

  async login(dto: LoginDto) {
    const user = await this.prisma.user.findUnique({
      where: { email: dto.email },
    });

    if (user && !user.password && user.googleId) {
      throw new UnauthorizedException('This account uses Google sign-in. Please continue with Google.');
    }

    if (!user || !user.password) {
      throw new UnauthorizedException('Incorrect email or password');
    }

    const isMatch = await bcrypt.compare(dto.password, user.password);
    if (!isMatch) {
      throw new UnauthorizedException('Incorrect email or password');
    }

    return this.toSession(user);
  }

  private async verifyGoogleCredential(credential: string): Promise<TokenPayload> {
    const clientId = this.config.get<string>('GOOGLE_CLIENT_ID');
    if (!clientId) {
      throw new ServiceUnavailableException('Google sign-in is not configured');
    }

    let payload: TokenPayload | undefined;
    try {
      // Checks Google's signature, issuer, expiry and that the token was issued for OUR client id
      const ticket = await this.googleClient.verifyIdToken({ idToken: credential, audience: clientId });
      payload = ticket.getPayload();
    } catch (err: any) {
      this.logger.warn(`Rejected Google credential: ${err?.message}`);
      throw new UnauthorizedException('Google sign-in failed. Please try again.');
    }

    if (!payload?.sub || !payload.email) {
      throw new UnauthorizedException('Google sign-in failed. Please try again.');
    }
    if (!payload.email_verified) {
      throw new UnauthorizedException('Your Google account email is not verified.');
    }
    return payload;
  }

  async googleLogin(credential: string) {
    const payload = await this.verifyGoogleCredential(credential);
    const googleId = payload.sub;
    const email = payload.email!.toLowerCase();

    // 1. Returning Google user
    const byGoogleId = await this.prisma.user.findUnique({
      where: { googleId },
      select: SAFE_USER_SELECT,
    });
    if (byGoogleId) return this.toSession(byGoogleId);

    // 2. Existing email/password account: link Google to it (Google has proven the user owns this email)
    const byEmail = await this.prisma.user.findUnique({ where: { email } });
    if (byEmail) {
      if (byEmail.googleId && byEmail.googleId !== googleId) {
        throw new ConflictException('This email is already linked to a different Google account.');
      }
      const linked = await this.prisma.user.update({
        where: { id: byEmail.id },
        data: {
          googleId,
          emailVerified: true,
          avatarUrl: byEmail.avatarUrl ?? payload.picture ?? null,
          name: byEmail.name ?? payload.name ?? null,
          // Password signups never proved email ownership. Someone could have pre-registered this
          // email to hijack the account later, so drop that unverified password on first Google link.
          ...(byEmail.emailVerified ? {} : { password: null }),
        },
        select: SAFE_USER_SELECT,
      });
      return this.toSession(linked);
    }

    // 3. Brand-new user
    try {
      const created = await this.prisma.user.create({
        data: {
          email,
          googleId,
          emailVerified: true,
          name: payload.name || email.split('@')[0],
          avatarUrl: payload.picture ?? null,
        },
        select: SAFE_USER_SELECT,
      });
      return this.toSession(created);
    } catch (err: any) {
      // Double-click / two tabs: the other request created the user first (conflict on googleId or email)
      if (err?.code === 'P2002') {
        const existing = await this.prisma.user.findFirst({
          where: { OR: [{ googleId }, { email }] },
          select: { ...SAFE_USER_SELECT, googleId: true },
        });
        if (existing) {
          const { googleId: existingGoogleId, ...sessionUser } = existing;
          if (!existingGoogleId) {
            const linked = await this.prisma.user.update({
              where: { id: existing.id },
              data: { googleId, emailVerified: true },
              select: SAFE_USER_SELECT,
            });
            return this.toSession(linked);
          }
          return this.toSession(sessionUser);
        }
      }
      throw err;
    }
  }

  /** Used by the JWT strategy on every request. Rejects tokens issued before the last version bump. */
  async validateUser(userId: string, tokenVersion = 0): Promise<PublicUser> {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: SAFE_USER_SELECT,
    });

    if (!user) {
      throw new NotFoundException('User not found');
    }
    if (user.tokenVersion !== tokenVersion) {
      throw new UnauthorizedException('Session expired');
    }

    return toPublicUser(user);
  }

  // ---------- Password reset ----------

  /** Always resolves the same way, so it can't be used to find out which emails have accounts. */
  async forgotPassword(email: string) {
    this.assertEmailAuth();
    const user = await this.prisma.user.findUnique({ where: { email }, select: { id: true, email: true } });
    if (user) {
      const raw = await this.tokens.issue(user.id, 'password_reset');
      const link = `${this.mail.appUrl}/reset-password?token=${encodeURIComponent(raw)}`;
      const { html, text } = actionEmail({
        heading: 'Reset your Ask Leo password',
        body: 'We received a request to reset your password. This link works once and expires in 30 minutes.',
        buttonLabel: 'Choose a new password',
        link,
        footer: "If you didn't ask for this, you can ignore this email — your password won't change.",
      });
      await this.mail.send({ to: user.email, subject: 'Reset your Ask Leo password', html, text, devLink: link });
    }
    return { ok: true };
  }

  /** Sets a new password, signs out every other device, and logs this one in. */
  async resetPassword(rawToken: string, newPassword: string) {
    const userId = await this.tokens.consume(rawToken, 'password_reset');
    const password = await bcrypt.hash(newPassword, 12);
    const user = await this.prisma.user.update({
      where: { id: userId },
      // Opening the emailed link proves the user owns the address
      data: { password, emailVerified: true, tokenVersion: { increment: 1 } },
      select: SAFE_USER_SELECT,
    });
    await this.prisma.authToken.deleteMany({ where: { userId, type: 'password_reset' } });
    return this.toSession(user);
  }

  // ---------- Email verification ----------

  async sendVerificationEmail(userId: string) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, email: true, emailVerified: true },
    });
    if (!user || user.emailVerified) return { ok: true, alreadyVerified: !!user?.emailVerified };

    const raw = await this.tokens.issue(user.id, 'email_verify');
    const link = `${this.mail.appUrl}/verify-email?token=${encodeURIComponent(raw)}`;
    const { html, text } = actionEmail({
      heading: 'Confirm your email',
      body: 'Confirm this address so you can recover your Ask Leo account if you ever forget your password.',
      buttonLabel: 'Confirm email',
      link,
      footer: "If you didn't create an Ask Leo account, you can ignore this email.",
    });
    await this.mail.send({ to: user.email, subject: 'Confirm your Ask Leo email', html, text, devLink: link });
    return { ok: true, alreadyVerified: false };
  }

  async verifyEmail(rawToken: string) {
    const userId = await this.tokens.consume(rawToken, 'email_verify');
    await this.prisma.user.update({ where: { id: userId }, data: { emailVerified: true } });
    return { ok: true };
  }

  // ---------- Sessions / account ----------

  /** Invalidates every session of this user (all devices). */
  async logoutEverywhere(userId: string) {
    await this.prisma.user.update({ where: { id: userId }, data: { tokenVersion: { increment: 1 } } });
    return { ok: true };
  }

  /**
   * Permanently deletes the account. Conversations, messages and auth tokens are removed by
   * cascade; usage analytics rows are kept for cost accounting but unlinked from the user.
   */
  async deleteAccount(userId: string, confirmation: string) {
    if (confirmation !== 'DELETE') {
      throw new BadRequestException('Type DELETE to confirm account deletion');
    }
    // Every file the user uploaded or Leo made for them: deleted from storage once the account is gone
    const files = await this.prisma.attachment.findMany({ where: { userId }, select: { storagePath: true } });
    await this.prisma.$transaction([
      this.prisma.llmRequestLog.updateMany({ where: { userId }, data: { userId: null, conversationId: null } }),
      // Video logs keep their cost / quality numbers, but nothing that points to the person or what they asked for
      this.prisma.videoGenerationLog.updateMany({
        where: { userId },
        data: { userId: null, conversationId: null, messageId: null, prompt: null },
      }),
      this.prisma.user.delete({ where: { id: userId } }),
    ]);
    if (files.length && this.storage) {
      const paths = files.map((f) => f.storagePath);
      paths.forEach((p) => this.storage!.forget(p));
      void this.storage.removeMany(paths);
    }
    return { ok: true };
  }
}
