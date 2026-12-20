import { BadRequestException, ConflictException, Inject, Injectable, UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import * as argon2 from 'argon2';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { ChangePasswordSchema, RegisterSchema, UpdateProfileSchema } from '@modelforge/shared';
import { AuditService } from '../audit/audit.service';
import { currentContext } from '../common/context';
import { randomToken, sha256 } from '../common/security';
import { APP_CONFIG, AppConfig } from '../config/config';
import { PrismaService } from '../prisma/prisma.service';
import { slugify } from '../workspaces/workspaces.service';
import { MailService } from './mail.service';

const ARGON = { type: argon2.argon2id, memoryCost: 19_456, timeCost: 2, parallelism: 1 };
const MAX_FAILED = 5;
const LOCK_MINUTES = 15;
// Hash of a random value, verified against for unknown emails so login timing does not reveal
// whether an account exists.
let dummyHash: Promise<string> | undefined;
const getDummyHash = () => (dummyHash ??= argon2.hash(randomToken(24), ARGON));

export interface TokenPair {
  accessToken: string;
  refreshToken: string;
  refreshExpiresAt: Date;
}

@Injectable()
export class AuthService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly jwt: JwtService,
    private readonly audit: AuditService,
    private readonly mail: MailService,
    @Inject(APP_CONFIG) private readonly cfg: AppConfig,
  ) {}

  async register(input: z.infer<typeof RegisterSchema>): Promise<TokenPair & { user: { id: string; email: string; name: string } }> {
    const exists = await this.prisma.user.findUnique({ where: { email: input.email }, select: { id: true } });
    if (exists) throw new ConflictException('Email đã được sử dụng');
    const passwordHash = await argon2.hash(input.password, ARGON);
    const wsName = input.workspaceName || `Workspace của ${input.name}`;
    const user = await this.prisma.user.create({
      data: {
        email: input.email,
        name: input.name,
        passwordHash,
        memberships: { create: { role: 'OWNER', workspace: { create: { name: wsName, slug: `${slugify(wsName)}-${randomToken(4).toLowerCase()}` } } } },
      },
    });
    await this.audit.record({ actorId: user.id, action: 'auth.registered', resourceType: 'user', resourceId: user.id });
    const tokens = await this.issueTokens(user.id, user.email);
    return { ...tokens, user: { id: user.id, email: user.email, name: user.name } };
  }

  async login(email: string, password: string): Promise<TokenPair> {
    const user = await this.prisma.user.findUnique({ where: { email } });
    if (!user) {
      await argon2.verify(await getDummyHash(), password).catch(() => false);
      await this.audit.record({ action: 'auth.login', outcome: 'failure', metadata: { reason: 'unknown_email' } });
      throw new UnauthorizedException('Email hoặc mật khẩu không đúng');
    }
    if (user.lockedUntil && user.lockedUntil > new Date()) {
      await this.audit.record({ actorId: user.id, action: 'auth.login', outcome: 'denied', metadata: { reason: 'locked' } });
      throw new UnauthorizedException('Tài khoản tạm khoá do đăng nhập sai nhiều lần. Thử lại sau.');
    }
    const ok = await argon2.verify(user.passwordHash, password).catch(() => false);
    if (!ok) {
      const failed = user.failedLogins + 1;
      await this.prisma.user.update({
        where: { id: user.id },
        data: { failedLogins: failed, lockedUntil: failed >= MAX_FAILED ? new Date(Date.now() + LOCK_MINUTES * 60_000) : null },
      });
      await this.audit.record({ actorId: user.id, action: 'auth.login', outcome: 'failure', metadata: { reason: 'bad_password', failed } });
      throw new UnauthorizedException('Email hoặc mật khẩu không đúng');
    }
    await this.prisma.user.update({ where: { id: user.id }, data: { failedLogins: 0, lockedUntil: null } });
    if (argon2.needsRehash(user.passwordHash, ARGON)) {
      await this.prisma.user.update({ where: { id: user.id }, data: { passwordHash: await argon2.hash(password, ARGON) } });
    }
    await this.audit.record({ actorId: user.id, action: 'auth.login' });
    return this.issueTokens(user.id, user.email);
  }

  private async issueTokens(userId: string, email: string, familyId: string = randomUUID()): Promise<TokenPair> {
    const accessToken = await this.jwt.signAsync({ sub: userId, email, typ: 'access' }, { expiresIn: this.cfg.JWT_ACCESS_TTL });
    // Refresh tokens are opaque random strings; only their SHA-256 is stored.
    const refreshToken = randomToken(48);
    const refreshExpiresAt = new Date(Date.now() + this.cfg.JWT_REFRESH_TTL_DAYS * 86_400_000);
    const ctx = currentContext();
    await this.prisma.refreshToken.create({
      data: { userId, familyId, tokenHash: sha256(refreshToken), expiresAt: refreshExpiresAt, ip: ctx?.ip, userAgent: ctx?.userAgent },
    });
    return { accessToken, refreshToken, refreshExpiresAt };
  }

  /** Rotating refresh tokens with reuse detection: replaying an old token revokes the whole family. */
  async refresh(refreshToken: string | undefined): Promise<TokenPair> {
    if (!refreshToken) throw new UnauthorizedException('Thiếu refresh token');
    const row = await this.prisma.refreshToken.findUnique({ where: { tokenHash: sha256(refreshToken) }, include: { user: true } });
    if (!row) throw new UnauthorizedException('Refresh token không hợp lệ');
    if (row.revokedAt) {
      await this.prisma.refreshToken.updateMany({ where: { familyId: row.familyId, revokedAt: null }, data: { revokedAt: new Date() } });
      await this.audit.record({ actorId: row.userId, action: 'auth.refresh_reuse_detected', outcome: 'denied', metadata: { familyId: row.familyId } });
      throw new UnauthorizedException('Phiên đăng nhập đã bị thu hồi');
    }
    if (row.expiresAt < new Date()) throw new UnauthorizedException('Phiên đăng nhập đã hết hạn');
    const next = await this.issueTokens(row.userId, row.user.email, row.familyId);
    const nextRow = await this.prisma.refreshToken.findUnique({ where: { tokenHash: sha256(next.refreshToken) }, select: { id: true } });
    await this.prisma.refreshToken.update({ where: { id: row.id }, data: { revokedAt: new Date(), replacedBy: nextRow?.id } });
    return next;
  }

  async logout(refreshToken: string | undefined, userId?: string): Promise<void> {
    if (!refreshToken) return;
    const row = await this.prisma.refreshToken.findUnique({ where: { tokenHash: sha256(refreshToken) } });
    if (row) await this.prisma.refreshToken.updateMany({ where: { familyId: row.familyId, revokedAt: null }, data: { revokedAt: new Date() } });
    await this.audit.record({ actorId: userId ?? row?.userId, action: 'auth.logout' });
  }

  async forgotPassword(email: string): Promise<void> {
    const user = await this.prisma.user.findUnique({ where: { email } });
    // Same response whether or not the account exists (no user enumeration).
    if (!user) return;
    const token = randomToken(32);
    await this.prisma.passwordResetToken.create({ data: { userId: user.id, tokenHash: sha256(token), expiresAt: new Date(Date.now() + 30 * 60_000) } });
    await this.mail.sendPasswordReset(user.email, `${this.cfg.WEB_URL}/reset-password?token=${encodeURIComponent(token)}`);
    await this.audit.record({ actorId: user.id, action: 'auth.password_reset_requested' });
  }

  async resetPassword(token: string, password: string): Promise<void> {
    const row = await this.prisma.passwordResetToken.findUnique({ where: { tokenHash: sha256(token) } });
    if (!row || row.usedAt || row.expiresAt < new Date()) throw new BadRequestException('Liên kết đặt lại mật khẩu không hợp lệ hoặc đã hết hạn');
    const passwordHash = await argon2.hash(password, ARGON);
    await this.prisma.$transaction([
      this.prisma.user.update({ where: { id: row.userId }, data: { passwordHash, failedLogins: 0, lockedUntil: null } }),
      this.prisma.passwordResetToken.update({ where: { id: row.id }, data: { usedAt: new Date() } }),
      this.prisma.refreshToken.updateMany({ where: { userId: row.userId, revokedAt: null }, data: { revokedAt: new Date() } }),
    ]);
    await this.audit.record({ actorId: row.userId, action: 'auth.password_reset' });
  }

  async changePassword(userId: string, input: z.infer<typeof ChangePasswordSchema>): Promise<void> {
    const user = await this.prisma.user.findUniqueOrThrow({ where: { id: userId } });
    if (!(await argon2.verify(user.passwordHash, input.currentPassword))) throw new BadRequestException('Mật khẩu hiện tại không đúng');
    await this.prisma.$transaction([
      this.prisma.user.update({ where: { id: userId }, data: { passwordHash: await argon2.hash(input.newPassword, ARGON) } }),
      this.prisma.refreshToken.updateMany({ where: { userId, revokedAt: null }, data: { revokedAt: new Date() } }),
    ]);
    await this.audit.record({ actorId: userId, action: 'auth.password_changed' });
  }

  async me(userId: string) {
    return this.prisma.user.findUniqueOrThrow({
      where: { id: userId },
      select: {
        id: true,
        email: true,
        name: true,
        avatarUrl: true,
        createdAt: true,
        memberships: { select: { role: true, workspace: { select: { id: true, name: true, slug: true } } } },
      },
    });
  }

  async updateProfile(userId: string, input: z.infer<typeof UpdateProfileSchema>) {
    await this.prisma.user.update({ where: { id: userId }, data: input });
    await this.audit.record({ actorId: userId, action: 'user.profile_updated', metadata: { fields: Object.keys(input) } });
    return this.me(userId);
  }
}
