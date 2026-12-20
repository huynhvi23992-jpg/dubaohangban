import { BadRequestException, Body, Controller, Get, Injectable, Module, NotFoundException, Param, ParseUUIDPipe, Post, Put, UseGuards } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { ConstraintsSchema, CreateProjectSchema, ModelSpec, ProblemType, redactText, UpdatePlanSchema } from '@modelforge/shared';
import { AuditService } from '../audit/audit.service';
import { AuthUser, CurrentUser, RequirePermission } from '../common/decorators';
import { ZodPipe } from '../common/zod.pipe';
import { MlClient } from '../ml/ml-client.service';
import { DatasetProfile } from '../planning/heuristic';
import { PlannerService, reconcile } from '../planning/planner.service';
import { PrismaService } from '../prisma/prisma.service';
import { ProvidersModule } from '../providers/providers.service';
import { QUEUES, QueueService } from '../queue/queue.module';
import { WorkspaceGuard } from '../workspaces/workspace.guard';

const PLAN_JOB = (actorId: string) => ({ actorId, attempts: 60, backoff: { type: 'fixed' as const, delay: 5_000 } });

@Injectable()
export class ProjectsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly queues: QueueService,
    private readonly audit: AuditService,
    private readonly planner: PlannerService,
    private readonly ml: MlClient,
  ) {}

  list(workspaceId: string) {
    return this.prisma.modelProject.findMany({
      where: { workspaceId },
      orderBy: { updatedAt: 'desc' },
      include: {
        datasetVersion: { select: { id: true, version: true, dataset: { select: { id: true, name: true } } } },
        runs: { orderBy: { createdAt: 'desc' }, take: 1, select: { id: true, status: true, progress: true, createdAt: true } },
      },
    });
  }

  async get(workspaceId: string, id: string) {
    const p = await this.prisma.modelProject.findFirst({
      where: { id, workspaceId },
      include: {
        datasetVersion: { select: { id: true, version: true, rowCount: true, columnCount: true, profileStatus: true, dataset: { select: { id: true, name: true } } } },
        plans: { orderBy: { version: 'desc' } },
        runs: { orderBy: { createdAt: 'desc' }, select: { id: true, status: true, progress: true, message: true, planId: true, createdAt: true, finishedAt: true, error: true } },
      },
    });
    if (!p) throw new NotFoundException('Không tìm thấy dự án');
    return p;
  }

  async create(workspaceId: string, actor: AuthUser, input: z.infer<typeof CreateProjectSchema>) {
    const dv = await this.prisma.datasetVersion.findFirst({ where: { id: input.datasetVersionId, dataset: { workspaceId, deletedAt: null } } });
    if (!dv) throw new NotFoundException('Không tìm thấy phiên bản dữ liệu');
    if (input.providerConnectionId) {
      const prov = await this.prisma.providerConnection.findFirst({ where: { id: input.providerConnectionId, workspaceId, deletedAt: null } });
      if (!prov) throw new NotFoundException('Không tìm thấy nhà cung cấp AI');
    }
    const project = await this.prisma.modelProject.create({
      data: {
        workspaceId,
        name: input.name,
        prompt: input.prompt,
        status: 'PLANNING',
        datasetVersionId: dv.id,
        providerConnectionId: input.providerConnectionId ?? null,
        targetColumn: input.targetColumn ?? null,
        problemType: input.problemType ?? null,
        constraints: input.constraints as Prisma.InputJsonValue,
        createdById: actor.id,
      },
    });
    await this.audit.record({
      workspaceId,
      actorId: actor.id,
      action: 'prompt.submitted',
      resourceType: 'project',
      resourceId: project.id,
      metadata: { prompt: redactText(input.prompt).slice(0, 2000), providerConnectionId: input.providerConnectionId, datasetVersionId: dv.id },
    });
    await this.queues.enqueue(QUEUES.plan, { workspaceId, projectId: project.id }, PLAN_JOB(actor.id));
    return project;
  }

  async replan(workspaceId: string, id: string, actor: AuthUser) {
    const p = await this.get(workspaceId, id);
    await this.prisma.modelProject.update({ where: { id: p.id }, data: { status: 'PLANNING' } });
    await this.queues.enqueue(QUEUES.plan, { workspaceId, projectId: p.id }, PLAN_JOB(actor.id));
    return { status: 'PLANNING' };
  }

  /** Worker: AI-assisted planning (waits for profiling to finish first). */
  async runPlanning(workspaceId: string, projectId: string, actorId?: string) {
    const p = await this.prisma.modelProject.findFirstOrThrow({ where: { id: projectId, workspaceId }, include: { datasetVersion: true, plans: { orderBy: { version: 'desc' }, take: 1 } } });
    const dv = p.datasetVersion;
    if (dv.profileStatus !== 'SUCCEEDED') {
      if (dv.profileStatus === 'FAILED') {
        await this.prisma.modelProject.update({ where: { id: p.id }, data: { status: 'FAILED' } });
        return;
      }
      throw new Error('PROFILE_NOT_READY'); // BullMQ retries with backoff
    }
    const hints = {
      prompt: p.prompt,
      targetColumn: p.targetColumn,
      problemType: p.problemType as ProblemType | null,
      constraints: ConstraintsSchema.parse(p.constraints ?? {}),
    };
    const result = await this.planner.plan(workspaceId, p.providerConnectionId, dv.profile as unknown as DatasetProfile, hints);
    const plan = await this.prisma.modelPlan.create({
      data: {
        projectId: p.id,
        version: (p.plans[0]?.version ?? 0) + 1,
        spec: result.spec as unknown as Prisma.InputJsonValue,
        source: result.source,
        providerConnectionId: p.providerConnectionId,
        promptTokens: result.promptTokens,
        completionTokens: result.completionTokens,
        warnings: result.warnings,
        createdById: actorId,
      },
    });
    await this.prisma.modelProject.update({ where: { id: p.id }, data: { status: 'PLANNED', problemType: result.spec.problemType, targetColumn: result.spec.target } });
    await this.audit.record({ workspaceId, actorId, action: 'plan.generated', resourceType: 'plan', resourceId: plan.id, metadata: { source: result.source, warnings: result.warnings.length } });
  }

  async updatePlan(workspaceId: string, id: string, actor: AuthUser, spec: ModelSpec) {
    const p = await this.get(workspaceId, id);
    const dv = await this.prisma.datasetVersion.findUniqueOrThrow({ where: { id: p.datasetVersion.id } });
    if (!dv.profile) throw new BadRequestException('Dữ liệu chưa được phân tích xong');
    const warnings: string[] = [];
    const constraints = ConstraintsSchema.parse(p.constraints ?? {});
    const clean = reconcile(spec, dv.profile as unknown as DatasetProfile, { prompt: p.prompt, targetColumn: spec.target, problemType: spec.problemType, constraints }, warnings);
    const plan = await this.prisma.modelPlan.create({
      data: { projectId: p.id, version: (p.plans[0]?.version ?? 0) + 1, spec: clean as unknown as Prisma.InputJsonValue, source: 'user_edit', warnings, createdById: actor.id },
    });
    await this.prisma.modelProject.update({ where: { id: p.id }, data: { status: 'PLANNED', problemType: clean.problemType, targetColumn: clean.target } });
    await this.audit.record({ workspaceId, actorId: actor.id, action: 'plan.edited', resourceType: 'plan', resourceId: plan.id });
    return plan;
  }

  async preview(workspaceId: string, id: string, planId: string) {
    const p = await this.get(workspaceId, id);
    const plan = p.plans.find((x) => x.id === planId);
    if (!plan) throw new NotFoundException('Không tìm thấy kế hoạch');
    return this.ml.codegen(plan.spec, 'csv', p.name);
  }
}

@Controller('workspaces/:workspaceId/projects')
@UseGuards(WorkspaceGuard)
export class ProjectsController {
  constructor(private readonly svc: ProjectsService) {}

  @Get()
  @RequirePermission('project:read')
  list(@Param('workspaceId', ParseUUIDPipe) ws: string) {
    return this.svc.list(ws);
  }

  @Post()
  @RequirePermission('project:write')
  create(@Param('workspaceId', ParseUUIDPipe) ws: string, @CurrentUser() u: AuthUser, @Body(new ZodPipe(CreateProjectSchema)) body: z.infer<typeof CreateProjectSchema>) {
    return this.svc.create(ws, u, body);
  }

  @Get(':id')
  @RequirePermission('project:read')
  get(@Param('workspaceId', ParseUUIDPipe) ws: string, @Param('id', ParseUUIDPipe) id: string) {
    return this.svc.get(ws, id);
  }

  @Post(':id/replan')
  @RequirePermission('project:write')
  replan(@Param('workspaceId', ParseUUIDPipe) ws: string, @Param('id', ParseUUIDPipe) id: string, @CurrentUser() u: AuthUser) {
    return this.svc.replan(ws, id, u);
  }

  @Put(':id/plan')
  @RequirePermission('project:write')
  updatePlan(@Param('workspaceId', ParseUUIDPipe) ws: string, @Param('id', ParseUUIDPipe) id: string, @CurrentUser() u: AuthUser, @Body(new ZodPipe(UpdatePlanSchema)) body: z.infer<typeof UpdatePlanSchema>) {
    return this.svc.updatePlan(ws, id, u, body.spec);
  }

  @Get(':id/plans/:planId/code-preview')
  @RequirePermission('project:read')
  preview(@Param('workspaceId', ParseUUIDPipe) ws: string, @Param('id', ParseUUIDPipe) id: string, @Param('planId', ParseUUIDPipe) planId: string) {
    return this.svc.preview(ws, id, planId);
  }
}

@Module({ imports: [ProvidersModule], controllers: [ProjectsController], providers: [ProjectsService, PlannerService], exports: [ProjectsService] })
export class ProjectsModule {}
