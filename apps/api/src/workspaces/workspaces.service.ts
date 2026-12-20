import { BadRequestException, Body, Controller, Delete, ForbiddenException, Get, HttpCode, Injectable, Module, NotFoundException, Param, ParseUUIDPipe, Patch, Post, UseGuards } from '@nestjs/common';
import { Role as PrismaRole } from '@prisma/client';
import { z } from 'zod';
import { CreateWorkspaceSchema, InviteMemberSchema, Role, ROLE_RANK, UpdateMemberSchema } from '@modelforge/shared';
import { AuditService } from '../audit/audit.service';
import { AuthUser, CurrentMembership, CurrentUser, MembershipCtx, RequirePermission } from '../common/decorators';
import { randomToken } from '../common/security';
import { ZodPipe } from '../common/zod.pipe';
import { PrismaService } from '../prisma/prisma.service';
import { WorkspaceGuard } from './workspace.guard';

export function slugify(input: string): string {
  return (
    input
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/đ/gi, 'd')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40) || 'workspace'
  );
}

@Injectable()
export class WorkspacesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  listForUser(userId: string) {
    return this.prisma.membership.findMany({
      where: { userId },
      select: { role: true, workspace: { select: { id: true, name: true, slug: true, createdAt: true } } },
      orderBy: { createdAt: 'asc' },
    });
  }

  async create(userId: string, name: string) {
    const ws = await this.prisma.workspace.create({
      data: { name, slug: `${slugify(name)}-${randomToken(4).toLowerCase()}`, memberships: { create: { userId, role: 'OWNER' } } },
    });
    await this.audit.record({ workspaceId: ws.id, actorId: userId, action: 'workspace.created', resourceType: 'workspace', resourceId: ws.id });
    return ws;
  }

  async rename(workspaceId: string, name: string, actorId: string) {
    const ws = await this.prisma.workspace.update({ where: { id: workspaceId }, data: { name } });
    await this.audit.record({ workspaceId, actorId, action: 'workspace.renamed', resourceType: 'workspace', resourceId: workspaceId });
    return ws;
  }

  async remove(workspaceId: string, actorId: string) {
    await this.audit.record({ workspaceId: null, actorId, action: 'workspace.deleted', resourceType: 'workspace', resourceId: workspaceId });
    await this.prisma.workspace.delete({ where: { id: workspaceId } });
  }

  members(workspaceId: string) {
    return this.prisma.membership.findMany({
      where: { workspaceId },
      select: { id: true, role: true, createdAt: true, user: { select: { id: true, email: true, name: true, avatarUrl: true } } },
      orderBy: { createdAt: 'asc' },
    });
  }

  private assertCanAssign(actor: MembershipCtx, target: Role) {
    if (ROLE_RANK[target] > ROLE_RANK[actor.role]) throw new ForbiddenException('Không thể gán vai trò cao hơn vai trò của bạn');
  }

  async invite(actor: MembershipCtx, actorId: string, email: string, role: Role) {
    this.assertCanAssign(actor, role);
    const user = await this.prisma.user.findUnique({ where: { email }, select: { id: true } });
    if (!user) throw new NotFoundException('Người dùng chưa có tài khoản. Hãy mời họ đăng ký trước.');
    const m = await this.prisma.membership.create({ data: { workspaceId: actor.workspaceId, userId: user.id, role: role as PrismaRole } });
    await this.audit.record({ workspaceId: actor.workspaceId, actorId, action: 'member.added', resourceType: 'membership', resourceId: m.id, metadata: { role } });
    return m;
  }

  async changeRole(actor: MembershipCtx, actorId: string, membershipId: string, role: Role) {
    const m = await this.prisma.membership.findFirst({ where: { id: membershipId, workspaceId: actor.workspaceId } });
    if (!m) throw new NotFoundException('Không tìm thấy thành viên');
    this.assertCanAssign(actor, role);
    if (ROLE_RANK[m.role as Role] > ROLE_RANK[actor.role]) throw new ForbiddenException('Không thể thay đổi thành viên có vai trò cao hơn');
    if (m.role === 'OWNER' && role !== 'OWNER') await this.ensureAnotherOwner(actor.workspaceId, m.id);
    const updated = await this.prisma.membership.update({ where: { id: m.id }, data: { role: role as PrismaRole } });
    await this.audit.record({ workspaceId: actor.workspaceId, actorId, action: 'member.role_changed', resourceType: 'membership', resourceId: m.id, metadata: { from: m.role, to: role } });
    return updated;
  }

  async removeMember(actor: MembershipCtx, actorId: string, membershipId: string) {
    const m = await this.prisma.membership.findFirst({ where: { id: membershipId, workspaceId: actor.workspaceId } });
    if (!m) throw new NotFoundException('Không tìm thấy thành viên');
    if (ROLE_RANK[m.role as Role] > ROLE_RANK[actor.role]) throw new ForbiddenException('Không thể xoá thành viên có vai trò cao hơn');
    if (m.role === 'OWNER') await this.ensureAnotherOwner(actor.workspaceId, m.id);
    await this.prisma.membership.delete({ where: { id: m.id } });
    await this.audit.record({ workspaceId: actor.workspaceId, actorId, action: 'member.removed', resourceType: 'membership', resourceId: m.id });
  }

  private async ensureAnotherOwner(workspaceId: string, excludeId: string) {
    const owners = await this.prisma.membership.count({ where: { workspaceId, role: 'OWNER', id: { not: excludeId } } });
    if (owners === 0) throw new BadRequestException('Workspace phải còn ít nhất một Owner');
  }
}

@Controller('workspaces')
export class WorkspacesController {
  constructor(private readonly svc: WorkspacesService) {}

  @Get()
  list(@CurrentUser() user: AuthUser) {
    return this.svc.listForUser(user.id);
  }

  @Post()
  create(@CurrentUser() user: AuthUser, @Body(new ZodPipe(CreateWorkspaceSchema)) body: z.infer<typeof CreateWorkspaceSchema>) {
    return this.svc.create(user.id, body.name);
  }

  @Patch(':workspaceId')
  @UseGuards(WorkspaceGuard)
  @RequirePermission('workspace:manage')
  rename(@Param('workspaceId', ParseUUIDPipe) id: string, @CurrentUser() user: AuthUser, @Body(new ZodPipe(CreateWorkspaceSchema)) body: z.infer<typeof CreateWorkspaceSchema>) {
    return this.svc.rename(id, body.name, user.id);
  }

  @Delete(':workspaceId')
  @HttpCode(204)
  @UseGuards(WorkspaceGuard)
  @RequirePermission('workspace:delete')
  remove(@Param('workspaceId', ParseUUIDPipe) id: string, @CurrentUser() user: AuthUser) {
    return this.svc.remove(id, user.id);
  }

  @Get(':workspaceId/members')
  @UseGuards(WorkspaceGuard)
  @RequirePermission('workspace:read')
  members(@Param('workspaceId', ParseUUIDPipe) id: string) {
    return this.svc.members(id);
  }

  @Post(':workspaceId/members')
  @UseGuards(WorkspaceGuard)
  @RequirePermission('members:manage')
  invite(@CurrentMembership() m: MembershipCtx, @CurrentUser() user: AuthUser, @Body(new ZodPipe(InviteMemberSchema)) body: z.infer<typeof InviteMemberSchema>) {
    return this.svc.invite(m, user.id, body.email, body.role);
  }

  @Patch(':workspaceId/members/:membershipId')
  @UseGuards(WorkspaceGuard)
  @RequirePermission('members:manage')
  changeRole(@CurrentMembership() m: MembershipCtx, @CurrentUser() user: AuthUser, @Param('membershipId', ParseUUIDPipe) mid: string, @Body(new ZodPipe(UpdateMemberSchema)) body: z.infer<typeof UpdateMemberSchema>) {
    return this.svc.changeRole(m, user.id, mid, body.role);
  }

  @Delete(':workspaceId/members/:membershipId')
  @HttpCode(204)
  @UseGuards(WorkspaceGuard)
  @RequirePermission('members:manage')
  removeMember(@CurrentMembership() m: MembershipCtx, @CurrentUser() user: AuthUser, @Param('membershipId', ParseUUIDPipe) mid: string) {
    return this.svc.removeMember(m, user.id, mid);
  }
}

@Module({ controllers: [WorkspacesController], providers: [WorkspacesService], exports: [WorkspacesService] })
export class WorkspacesModule {}
