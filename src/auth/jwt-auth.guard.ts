import { HttpException, Injectable, UnauthorizedException, type ExecutionContext } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';

@Injectable()
export class JwtAuthGuard extends AuthGuard('jwt') {}

/**
 * Routes guests can use too (chat, usage). No token = a guest. A token that is sent but no longer
 * valid is an error, never a silent guest: a signed-in user whose session ended would otherwise
 * keep chatting while nothing was saved, and later find those messages missing from the chat.
 */
@Injectable()
export class OptionalJwtAuthGuard extends AuthGuard('jwt') {
  handleRequest<TUser = any>(err: any, user: any, _info: any, context: ExecutionContext): TUser {
    if (user) return user;
    const authorization = context.switchToHttp().getRequest<{ headers: Record<string, unknown> }>().headers.authorization;
    if (!authorization) return null as TUser;
    // Database not answering (503) stays that; a bad or expired token means the session is over
    if (err instanceof HttpException) throw err;
    throw new UnauthorizedException('Your session has ended. Please log in again.');
  }
}
