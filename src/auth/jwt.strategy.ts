import { HttpException, Injectable, ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import { PassportStrategy } from '@nestjs/passport';
import { ExtractJwt, Strategy } from 'passport-jwt';
import { ConfigService } from '@nestjs/config';
import { AuthService } from './auth.service.js';
import { getJwtSecret } from './jwt-secret.js';

@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy) {
  constructor(
    private readonly configService: ConfigService,
    private readonly authService: AuthService,
  ) {
    super({
      jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
      ignoreExpiration: false,
      secretOrKey: getJwtSecret(configService),
    });
  }

  async validate(payload: { sub: string; email: string; tv?: number }) {
    try {
      // tv = token version; tokens minted before a password reset / logout-everywhere are rejected
      return await this.authService.validateUser(payload.sub, payload.tv ?? 0);
    } catch (err) {
      // A deleted account or an old token: the session is over
      if (err instanceof HttpException) throw new UnauthorizedException('Invalid or expired token');
      // The database didn't answer (busy, restarting): not a reason to sign the user out, so the
      // page shows "try again" instead of logging them out and hiding their chats
      throw new ServiceUnavailableException('Could not check your session right now. Please try again.');
    }
  }
}
