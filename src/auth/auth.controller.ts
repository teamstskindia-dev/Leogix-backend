import { Controller, Post, Get, Delete, Body, UseGuards, Req, HttpCode } from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { AuthService } from './auth.service.js';
import { RegisterDto } from './dto/register.dto.js';
import { LoginDto } from './dto/login.dto.js';
import { CheckEmailDto } from './dto/check-email.dto.js';
import { GoogleLoginDto } from './dto/google-login.dto.js';
import {
  DeleteAccountDto,
  ForgotPasswordDto,
  ResendSignupDto,
  ResetPasswordDto,
  TokenDto,
  VerifySignupDto,
} from './dto/account.dto.js';
import { JwtAuthGuard } from './jwt-auth.guard.js';
import type { AuthenticatedRequest } from './authenticated-request.js';

// Much stricter than the global limits: slows down password guessing and email probing
const AUTH_THROTTLE = {
  short: { limit: 3, ttl: 1000 },
  medium: { limit: 10, ttl: 60_000 },
  long: { limit: 30, ttl: 15 * 60_000 },
};

// Endpoints that send email: keep them rare so nobody can spam an inbox through us
const EMAIL_THROTTLE = {
  short: { limit: 1, ttl: 1000 },
  medium: { limit: 3, ttl: 60_000 },
  long: { limit: 6, ttl: 60 * 60_000 },
};

@ApiTags('Auth')
@Controller('auth')
export class AuthController {
  constructor(private readonly authService: AuthService) {}

  // Which sign-in methods the login screen should offer
  @ApiOperation({ summary: 'Get available sign-in methods configuration' })
  @Get('config')
  config() {
    return { emailAuth: this.authService.emailAuthAvailable() };
  }

  @ApiOperation({ summary: 'Check if an email is already registered' })
  @Throttle(AUTH_THROTTLE)
  @Post('check-email')
  @HttpCode(200)
  async checkEmail(@Body() dto: CheckEmailDto) {
    return await this.authService.checkEmail(dto.email);
  }

  // Step 1 of sign-up: emails a 6-digit code. No account is created yet.
  @ApiOperation({ summary: 'Initiate registration (sends a 6-digit OTP code to email)' })
  @Throttle(EMAIL_THROTTLE)
  @Post('register')
  @HttpCode(200)
  async register(@Body() dto: RegisterDto) {
    return await this.authService.startSignup(dto);
  }

  // Step 2: the correct code creates the (already verified) account and logs the user in
  @ApiOperation({ summary: 'Verify 6-digit signup OTP code and complete registration' })
  @Throttle(AUTH_THROTTLE)
  @Post('register/verify')
  @HttpCode(200)
  async verifySignup(@Body() dto: VerifySignupDto) {
    return await this.authService.verifySignup(dto.email, dto.code);
  }

  @ApiOperation({ summary: 'Resend registration OTP verification code' })
  @Throttle(EMAIL_THROTTLE)
  @Post('register/resend')
  @HttpCode(200)
  async resendSignupCode(@Body() dto: ResendSignupDto) {
    return await this.authService.resendSignupCode(dto.email);
  }

  @ApiOperation({ summary: 'Log in with email and password' })
  @Throttle(AUTH_THROTTLE)
  @Post('login')
  @HttpCode(200)
  async login(@Body() dto: LoginDto) {
    return await this.authService.login(dto);
  }

  @ApiOperation({ summary: 'Sign in with Google OAuth ID token' })
  @Throttle(AUTH_THROTTLE)
  @Post('google')
  @HttpCode(200)
  async googleLogin(@Body() dto: GoogleLoginDto) {
    return await this.authService.googleLogin(dto.credential);
  }

  @ApiOperation({ summary: 'Request password reset email' })
  @Throttle(EMAIL_THROTTLE)
  @Post('forgot-password')
  @HttpCode(200)
  async forgotPassword(@Body() dto: ForgotPasswordDto) {
    return await this.authService.forgotPassword(dto.email);
  }

  @ApiOperation({ summary: 'Reset password using token' })
  @Throttle(AUTH_THROTTLE)
  @Post('reset-password')
  @HttpCode(200)
  async resetPassword(@Body() dto: ResetPasswordDto) {
    return await this.authService.resetPassword(dto.token, dto.password);
  }

  @ApiOperation({ summary: 'Verify email using token' })
  @Throttle(AUTH_THROTTLE)
  @Post('verify-email')
  @HttpCode(200)
  async verifyEmail(@Body() dto: TokenDto) {
    return await this.authService.verifyEmail(dto.token);
  }

  @ApiOperation({ summary: 'Resend verification email to current user' })
  @ApiBearerAuth('JWT-auth')
  @Throttle(EMAIL_THROTTLE)
  @UseGuards(JwtAuthGuard)
  @Post('resend-verification')
  @HttpCode(200)
  async resendVerification(@Req() req: AuthenticatedRequest) {
    return await this.authService.sendVerificationEmail(req.user!.id);
  }

  @ApiOperation({ summary: 'Get current authenticated user profile' })
  @ApiBearerAuth('JWT-auth')
  @UseGuards(JwtAuthGuard)
  @Get('me')
  getMe(@Req() req: AuthenticatedRequest) {
    return {
      user: req.user,
    };
  }

  // Signs out every device (all previously issued tokens stop working)
  @ApiOperation({ summary: 'Invalidate all tokens and sign out of all sessions/devices' })
  @ApiBearerAuth('JWT-auth')
  @UseGuards(JwtAuthGuard)
  @Post('logout-all')
  @HttpCode(200)
  async logoutAll(@Req() req: AuthenticatedRequest) {
    return await this.authService.logoutEverywhere(req.user!.id);
  }

  @ApiOperation({ summary: 'Permanently delete user account' })
  @ApiBearerAuth('JWT-auth')
  @Throttle(AUTH_THROTTLE)
  @UseGuards(JwtAuthGuard)
  @Delete('me')
  async deleteAccount(@Req() req: AuthenticatedRequest, @Body() dto: DeleteAccountDto) {
    return await this.authService.deleteAccount(req.user!.id, dto.confirmation);
  }
}
