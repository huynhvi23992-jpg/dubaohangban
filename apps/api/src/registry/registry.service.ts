import { BadRequestException, Body, Controller, Get, Injectable, Module, NotFoundException, Param, ParseUUIDPipe, Patch, UseGuards } from '@nestjs/common';
import { z } from 'zod';
import { AuditService } from '../audit/audit.service';
import { AuthUser, CurrentUser, RequirePermission } from '../common/decorators';
import { ZodPipe } from '../common/zod.pipe';
import { PrismaService } from '../prisma/prisma.service';
import { WorkspaceGuard } from '../workspaces/workspace.guard';

const StageSchema = z.object({ stage: z.enum(['NONE', 'STAGING', 'ARCHIVED']) });

@Injectable()
export class RegistryService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  list(workspaceId: string) {
    return this.prisma.registeredModel.findMany({
      where: { workspaceId },
      orderBy: { createdAt: 'desc' },
      include: { versions: { orderBy: { version: 'desc' }, select: { id: true, version: true, algorithm: true, metrics: true, stage: true, createdAt: true } } },
    });
  }

  async version(workspaceId: string, versionId: string) {
    const v = await this.prisma.modelVersion.findFirst({
      where: { id: versionId, registeredModel: { workspaceId } },
      include: {
        registeredModel: true,
        run: { select: { id: true, seed: true, planId: true, datasetVersionId: true, startedAt: true, finishedAt: true, plan: { select: { version: true, spec: true } } } },
        revisions: { include: { deployment: { select: { id: true, name: true, environment: true, status: true } } } },
      },
    });
    if (!v) throw new NotFoundException('Không tìm thấy phiên bản mô hình');
    return v;
  }

  /** Manual stage changes. PRODUCTION is only reachable through an approved deployment. */
  async setStage(workspaceId: string, versionId: string, stage: 'NONE' | 'STAGING' | 'ARCHIVED', actor: AuthUser) {
    const v = await this.version(workspaceId, versionId);
    if (stage === 'ARCHIVED' && v.revisions.some((r) => r.status === 'ACTIVE')) throw new BadRequestException('Không thể lưu trữ phiên bản đang được triển khai');
    const updated = await this.prisma.modelVersion.update({ where: { id: v.id }, data: { stage } });
    await this.audit.record({ workspaceId, actorId: actor.id, action: 'model.stage_changed', resourceType: 'model_version', resourceId: v.id, metadata: { from: v.stage, to: stage } });
    return updated;
  }
}

@Controller('workspaces/:workspaceId/models')
@UseGuards(WorkspaceGuard)
export class RegistryController {
  constructor(private readonly svc: RegistryService) {}

  @Get()
  @RequirePermission('model:read')
  list(@Param('workspaceId', ParseUUIDPipe) ws: string) {
    return this.svc.list(ws);
  }

  @Get('versions/:versionId')
  @RequirePermission('model:read')
  version(@Param('workspaceId', ParseUUIDPipe) ws: string, @Param('versionId', ParseUUIDPipe) id: string) {
    return this.svc.version(ws, id);
  }

  @Patch('versions/:versionId/stage')
  @RequirePermission('model:promote')
  stage(@Param('workspaceId', ParseUUIDPipe) ws: string, @Param('versionId', ParseUUIDPipe) id: string, @CurrentUser() u: AuthUser, @Body(new ZodPipe(StageSchema)) body: z.infer<typeof StageSchema>) {
    return this.svc.setStage(ws, id, body.stage, u);
  }
}

@Module({ controllers: [RegistryController], providers: [RegistryService], exports: [RegistryService] })
export class RegistryModule {}
