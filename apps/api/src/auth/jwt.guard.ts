import { CanActivate, ExecutionContext, Injectable, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { currentContext } from '../common/context';
import { AuthedRequest, IS_PUBLIC } from '../common/decorators';

interface AccessClaims {
  sub: string;
  email: string;
  typ: 'access';
}

/** Global guard: every route requires a valid access token unless decorated with @Public(). */
@Injectable()
export class JwtAuthGuard implements CanActivate {
  constructor(
    private readonly jwt: JwtService,
    private readonly reflector: Reflector,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    if (this.reflector.getAllAndOverride<boolean>(IS_PUBLIC, [ctx.getHandler(), ctx.getClass()])) return true;
    const req = ctx.switchToHttp().getRequest<AuthedRequest>();
    const header = req.headers.authorization;
    if (!header?.startsWith('Bearer ')) throw new UnauthorizedException('Thiếu access token');
    try {
      const claims = await this.jwt.verifyAsync<AccessClaims>(header.slice(7), { algorithms: ['HS256'] });
      if (claims.typ !== 'access') throw new Error('wrong token type');
      req.user = { id: claims.sub, email: claims.email };
      const store = currentContext();
      if (store) store.userId = claims.sub;
      return true;
    } catch {
      throw new UnauthorizedException('Access token không hợp lệ hoặc đã hết hạn');
    }
  }
}
