import {
  Injectable,
  ConflictException,
  UnauthorizedException,
  NotFoundException,
  ServiceUnavailableException,
  BadRequestException,
  Logger,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { OAuth2Client, type TokenPayload } from 'google-auth-library';
import bcrypt from 'bcryptjs';
import { PrismaService } from '../prisma/prisma.service.js';
import { RegisterDto } from './dto/register.dto.js';
import { LoginDto } from './dto/login.dto.js';
import { AuthTokenService } from './auth-token.service.js';
import { MailService, actionEmail } from '../mail/mail.service.js';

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
const toPublicUser = (user: SessionUser): PublicUser => ({
  id: user.id,
  email: user.email,
  name: user.name,
  avatarUrl: user.avatarUrl,
  role: user.role,
  plan: user.plan,
  planExpiresAt: user.planExpiresAt,
  emailVerified: user.emailVerified,
  createdAt: user.createdAt,
});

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
  ) {}

  private toSession(user: SessionUser) {
    const accessToken = this.jwtService.sign({
      sub: user.id,
      email: user.email,
      role: user.role,
      plan: user.plan,
      // Token version: bumping it on the user invalidates every JWT issued before
      tv: user.tokenVersion,
    });
    return { user: toPublicUser(user), accessToken, token: accessToken };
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

  async register(dto: RegisterDto) {
    const existing = await this.prisma.user.findUnique({
      where: { email: dto.email },
    });

    if (existing) {
      throw new ConflictException('An account with this email already exists');
    }

    const hashedPassword = await bcrypt.hash(dto.password, 12);

    let user: SessionUser;
    try {
      user = await this.prisma.user.create({
        data: {
          email: dto.email,
          password: hashedPassword,
          name: dto.name || dto.email.split('@')[0],
        },
        select: SAFE_USER_SELECT,
      });
    } catch (err: any) {
      // Unique constraint hit by a concurrent registration with the same email
      if (err?.code === 'P2002') {
        throw new ConflictException('An account with this email already exists');
      }
      throw err;
    }

    void this.sendVerificationEmail(user.id).catch(() => undefined);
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
      // Double-click / two tabs: the other request created the user first
      if (err?.code === 'P2002') {
        const existing = await this.prisma.user.findUnique({
          where: { googleId },
          select: SAFE_USER_SELECT,
        });
        if (existing) return this.toSession(existing);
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
    const user = await this.prisma.user.findUnique({ where: { email }, select: { id: true, email: true } });
    if (user) {
      const raw = await this.tokens.issue(user.id, 'password_reset');
      const link = `${this.mail.appUrl}/reset-password?token=${encodeURIComponent(raw)}`;
      const { html, text } = actionEmail({
        heading: 'Reset your Leogix password',
        body: 'We received a request to reset your password. This link works once and expires in 30 minutes.',
        buttonLabel: 'Choose a new password',
        link,
        footer: "If you didn't ask for this, you can ignore this email — your password won't change.",
      });
      await this.mail.send({ to: user.email, subject: 'Reset your Leogix password', html, text, devLink: link });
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
      body: 'Confirm this address so you can recover your Leogix account if you ever forget your password.',
      buttonLabel: 'Confirm email',
      link,
      footer: "If you didn't create a Leogix account, you can ignore this email.",
    });
    await this.mail.send({ to: user.email, subject: 'Confirm your Leogix email', html, text, devLink: link });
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
    await this.prisma.$transaction([
      this.prisma.llmRequestLog.updateMany({ where: { userId }, data: { userId: null, conversationId: null } }),
      this.prisma.user.delete({ where: { id: userId } }),
    ]);
    return { ok: true };
  }
}
