import {
  Injectable,
  ConflictException,
  UnauthorizedException,
  NotFoundException,
  ServiceUnavailableException,
  Logger,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { OAuth2Client, type TokenPayload } from 'google-auth-library';
import bcrypt from 'bcryptjs';
import { PrismaService } from '../prisma/prisma.service.js';
import { RegisterDto } from './dto/register.dto.js';
import { LoginDto } from './dto/login.dto.js';

const SAFE_USER_SELECT = {
  id: true,
  email: true,
  name: true,
  avatarUrl: true,
  role: true,
  plan: true,
  createdAt: true,
} as const;

type SessionUser = {
  id: string;
  email: string;
  name: string | null;
  avatarUrl: string | null;
  role: string;
  plan: string;
  createdAt: Date;
};

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);
  private readonly googleClient = new OAuth2Client();

  constructor(
    private readonly prisma: PrismaService,
    private readonly jwtService: JwtService,
    private readonly config: ConfigService,
  ) {}

  private toSession(user: SessionUser) {
    const accessToken = this.jwtService.sign({
      sub: user.id,
      email: user.email,
      role: user.role,
      plan: user.plan,
    });
    const safeUser: SessionUser = {
      id: user.id,
      email: user.email,
      name: user.name,
      avatarUrl: user.avatarUrl,
      role: user.role,
      plan: user.plan,
      createdAt: user.createdAt,
    };
    return { user: safeUser, accessToken, token: accessToken };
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

  async validateUser(userId: string) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: SAFE_USER_SELECT,
    });

    if (!user) {
      throw new NotFoundException('User not found');
    }

    return user;
  }
}
