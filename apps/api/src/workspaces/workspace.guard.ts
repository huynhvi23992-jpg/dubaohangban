import { CanActivate, ExecutionContext, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { hasPermission, Permission, Role } from '@modelforge/shared';
import { AuthedRequest, PERMISSION_KEY } from '../common/decorators';
import { PrismaService } from '../prisma/prisma.service';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Tenant isolation + RBAC. Resolves the caller's membership in `:workspaceId` and checks the
 * permission declared with @RequirePermission. Non-members get 404 (no tenant enumeration).
 */
@Injectable()
export class WorkspaceGuard implements CanActivate {
  constructor(
    private readonly prisma: PrismaService,
    private readonly reflector: Reflector,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const req = ctx.switchToHttp().getRequest<AuthedRequest>();
    const raw = req.params.workspaceId as unknown;
    const workspaceId = typeof raw === 'string' ? raw : '';
    if (!req.user || !workspaceId || !UUID.test(workspaceId)) throw new NotFoundException('Không tìm thấy workspace');
    const membership = await this.prisma.membership.findUnique({
      where: { userId_workspaceId: { userId: req.user.id, workspaceId } },
      select: { role: true },
    });
    if (!membership) throw new NotFoundException('Không tìm thấy workspace');
    const required = this.reflector.getAllAndOverride<Permission | undefined>(PERMISSION_KEY, [ctx.getHandler(), ctx.getClass()]);
    const role = membership.role as Role;
    if (required && !hasPermission(role, required)) {
      throw new ForbiddenException({ message: 'Bạn không có quyền thực hiện thao tác này', error: 'forbidden', details: { required, role } });
    }
    req.membership = { workspaceId, role };
    return true;
  }
}
