import { Body, Controller, Get, Module, Param, ParseUUIDPipe, Post, Sse, UseGuards } from '@nestjs/common';
import { z } from 'zod';
import { StartTrainingSchema } from '@modelforge/shared';
import { AuthUser, CurrentUser, RequirePermission } from '../common/decorators';
import { ZodPipe } from '../common/zod.pipe';
import { WorkspaceGuard } from '../workspaces/workspace.guard';
import { TrainingService } from './training.service';

@Controller('workspaces/:workspaceId')
@UseGuards(WorkspaceGuard)
export class TrainingController {
  constructor(private readonly svc: TrainingService) {}

  @Post('projects/:projectId/runs')
  @RequirePermission('training:run')
  start(@Param('workspaceId', ParseUUIDPipe) ws: string, @Param('projectId', ParseUUIDPipe) pid: string, @CurrentUser() u: AuthUser, @Body(new ZodPipe(StartTrainingSchema)) body: z.infer<typeof StartTrainingSchema>) {
    return this.svc.start(ws, pid, body.planId, u);
  }

  @Get('projects/:projectId/comparison')
  @RequirePermission('model:read')
  comparison(@Param('workspaceId', ParseUUIDPipe) ws: string, @Param('projectId', ParseUUIDPipe) pid: string) {
    return this.svc.comparison(ws, pid);
  }

  @Get('runs/:runId')
  @RequirePermission('project:read')
  get(@Param('workspaceId', ParseUUIDPipe) ws: string, @Param('runId', ParseUUIDPipe) id: string) {
    return this.svc.get(ws, id);
  }

  @Sse('runs/:runId/events')
  @RequirePermission('project:read')
  events(@Param('workspaceId', ParseUUIDPipe) ws: string, @Param('runId', ParseUUIDPipe) id: string) {
    return this.svc.events(ws, id);
  }

  @Post('runs/:runId/cancel')
  @RequirePermission('training:run')
  cancel(@Param('workspaceId', ParseUUIDPipe) ws: string, @Param('runId', ParseUUIDPipe) id: string, @CurrentUser() u: AuthUser) {
    return this.svc.cancel(ws, id, u);
  }

  @Get('runs/:runId/artifacts')
  @RequirePermission('project:read')
  artifacts(@Param('workspaceId', ParseUUIDPipe) ws: string, @Param('runId', ParseUUIDPipe) id: string) {
    return this.svc.artifacts(ws, id);
  }

  @Get('runs/:runId/artifacts/:artifactId')
  @RequirePermission('project:read')
  artifact(@Param('workspaceId', ParseUUIDPipe) ws: string, @Param('runId', ParseUUIDPipe) id: string, @Param('artifactId', ParseUUIDPipe) aid: string, @CurrentUser() u: AuthUser) {
    return this.svc.artifactContent(ws, id, aid, u);
  }
}

@Module({ controllers: [TrainingController], providers: [TrainingService], exports: [TrainingService] })
export class TrainingModule {}
