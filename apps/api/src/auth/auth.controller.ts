import { Body, Controller, Get, HttpCode, Inject, Module, Patch, Post, Req, Res } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { JwtModule } from '@nestjs/jwt';
import { Throttle } from '@nestjs/throttler';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { ChangePasswordSchema, ForgotPasswordSchema, LoginSchema, RegisterSchema, ResetPasswordSchema, UpdateProfileSchema } from '@modelforge/shared';
import { AuthUser, CurrentUser, Public } from '../common/decorators';
import { ZodPipe } from '../common/zod.pipe';
import { APP_CONFIG, AppConfig, loadConfig } from '../config/config';
import { AuthService, TokenPair } from './auth.service';
import { JwtAuthGuard } from './jwt.guard';
import { MailService } from './mail.service';

export const REFRESH_COOKIE = 'mf_rt';

@Controller('auth')
export class AuthController {
  constructor(
    private readonly auth: AuthService,
    @Inject(APP_CONFIG) private readonly cfg: AppConfig,
  ) {}

  /** Refresh token lives only in an httpOnly, SameSite=Strict cookie scoped to /api/v1/auth. */
  private setRefreshCookie(res: Response, t: TokenPair): { accessToken: string } {
    res.cookie(REFRESH_COOKIE, t.refreshToken, {
      httpOnly: true,
      secure: this.cfg.NODE_ENV === 'production',
      sameSite: 'strict',
      path: '/api/v1/auth',
      expires: t.refreshExpiresAt,
    });
    return { accessToken: t.accessToken };
  }

  @Public()
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post('register')
  async register(@Body(new ZodPipe(RegisterSchema)) body: z.infer<typeof RegisterSchema>, @Res({ passthrough: true }) res: Response) {
    const out = await this.auth.register(body);
    return { ...this.setRefreshCookie(res, out), user: out.user };
  }

  @Public()
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @HttpCode(200)
  @Post('login')
  async login(@Body(new ZodPipe(LoginSchema)) body: z.infer<typeof LoginSchema>, @Res({ passthrough: true }) res: Response) {
    return this.setRefreshCookie(res, await this.auth.login(body.email, body.password));
  }

  @Public()
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @HttpCode(200)
  @Post('refresh')
  async refresh(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    return this.setRefreshCookie(res, await this.auth.refresh(req.cookies?.[REFRESH_COOKIE]));
  }

  @Public()
  @HttpCode(204)
  @Post('logout')
  async logout(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    await this.auth.logout(req.cookies?.[REFRESH_COOKIE]);
    res.clearCookie(REFRESH_COOKIE, { path: '/api/v1/auth' });
  }

  @Public()
  @Throttle({ default: { limit: 3, ttl: 60_000 } })
  @HttpCode(202)
  @Post('forgot-password')
  async forgot(@Body(new ZodPipe(ForgotPasswordSchema)) body: z.infer<typeof ForgotPasswordSchema>) {
    await this.auth.forgotPassword(body.email);
    return { message: 'Nếu email tồn tại, liên kết đặt lại mật khẩu đã được gửi.' };
  }

  @Public()
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @HttpCode(204)
  @Post('reset-password')
  async reset(@Body(new ZodPipe(ResetPasswordSchema)) body: z.infer<typeof ResetPasswordSchema>) {
    await this.auth.resetPassword(body.token, body.password);
  }

  @HttpCode(204)
  @Post('change-password')
  async changePassword(@CurrentUser() user: AuthUser, @Body(new ZodPipe(ChangePasswordSchema)) body: z.infer<typeof ChangePasswordSchema>) {
    await this.auth.changePassword(user.id, body);
  }

  @Get('me')
  me(@CurrentUser() user: AuthUser) {
    return this.auth.me(user.id);
  }

  @Patch('me')
  updateMe(@CurrentUser() user: AuthUser, @Body(new ZodPipe(UpdateProfileSchema)) body: z.infer<typeof UpdateProfileSchema>) {
    return this.auth.updateProfile(user.id, body);
  }
}

@Module({
  imports: [
    JwtModule.registerAsync({
      useFactory: () => {
        const cfg = loadConfig();
        return { secret: cfg.JWT_ACCESS_SECRET, signOptions: { algorithm: 'HS256', issuer: 'modelforge' }, verifyOptions: { issuer: 'modelforge' } };
      },
    }),
  ],
  controllers: [AuthController],
  providers: [AuthService, MailService, { provide: APP_GUARD, useClass: JwtAuthGuard }],
  exports: [AuthService, JwtModule],
})
export class AuthModule {}
