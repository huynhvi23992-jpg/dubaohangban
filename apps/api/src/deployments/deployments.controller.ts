import { BadRequestException, Body, Controller, Delete, Get, Headers, HttpCode, Module, Param, ParseUUIDPipe, Patch, Post, UploadedFile, UseGuards, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { Throttle } from '@nestjs/throttler';
import { diskStorage } from 'multer';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { z } from 'zod';
import { CreateDeploymentSchema, CreateEndpointKeySchema, PredictSchema, ReviewDecisionSchema } from '@modelforge/shared';
import { AuthUser, CurrentMembership, CurrentUser, MembershipCtx, Public, RequirePermission } from '../common/decorators';
import { ZodPipe } from '../common/zod.pipe';
import { loadConfig } from '../config/config';
import { WorkspaceGuard } from '../workspaces/workspace.guard';
import { DeploymentsService } from './deployments.service';

const RollbackSchema = z.object({ toRevisionId: z.string().uuid().optional() });
const DeployVersionSchema = z.object({ modelVersionId: z.string().uuid() });
const UpdateDeploymentSchema = z.object({ rateLimitPerMinute: z.number().int().min(1).max(100_000).optional(), logPayloads: z.boolean().optional() });
const SlugSchema = z.string().regex(/^[a-z0-9-]{3,80}$/);

@Controller('workspaces/:workspaceId/deployments')
@UseGuards(WorkspaceGuard)
export class DeploymentsController {
  constructor(private readonly svc: DeploymentsService) {}

  @Get()
  @RequirePermission('deployment:read')
  list(@Param('workspaceId', ParseUUIDPipe) ws: string) {
    return this.svc.list(ws);
  }

  @Post()
  @RequirePermission('deployment:write')
  create(@Param('workspaceId', ParseUUIDPipe) ws: string, @CurrentUser() u: AuthUser, @Body(new ZodPipe(CreateDeploymentSchema)) body: z.infer<typeof CreateDeploymentSchema>) {
    return this.svc.create(ws, u, body);
  }

  @Get(':id')
  @RequirePermission('deployment:read')
  get(@Param('workspaceId', ParseUUIDPipe) ws: string, @Param('id', ParseUUIDPipe) id: string) {
    return this.svc.get(ws, id);
  }

  @Patch(':id')
  @RequirePermission('deployment:write')
  update(@Param('workspaceId', ParseUUIDPipe) ws: string, @Param('id', ParseUUIDPipe) id: string, @CurrentUser() u: AuthUser, @Body(new ZodPipe(UpdateDeploymentSchema)) body: z.infer<typeof UpdateDeploymentSchema>) {
    return this.svc.update(ws, id, body, u);
  }

  @Post(':id/revisions')
  @RequirePermission('deployment:write')
  deployVersion(@Param('workspaceId', ParseUUIDPipe) ws: string, @Param('id', ParseUUIDPipe) id: string, @CurrentUser() u: AuthUser, @Body(new ZodPipe(DeployVersionSchema)) body: z.infer<typeof DeployVersionSchema>) {
    return this.svc.deployVersion(ws, id, body.modelVersionId, u);
  }

  @Post(':id/revisions/:revisionId/review')
  @HttpCode(200)
  @RequirePermission('deployment:approve')
  review(@Param('workspaceId', ParseUUIDPipe) ws: string, @Param('id', ParseUUIDPipe) id: string, @Param('revisionId', ParseUUIDPipe) rid: string, @CurrentUser() u: AuthUser, @Body(new ZodPipe(ReviewDecisionSchema)) body: z.infer<typeof ReviewDecisionSchema>) {
    return this.svc.review(ws, id, rid, body.approve, body.comment, u);
  }

  @Post(':id/rollback')
  @HttpCode(200)
  @RequirePermission('deployment:write')
  rollback(@Param('workspaceId', ParseUUIDPipe) ws: string, @Param('id', ParseUUIDPipe) id: string, @CurrentUser() u: AuthUser, @CurrentMembership() m: MembershipCtx, @Body(new ZodPipe(RollbackSchema)) body: z.infer<typeof RollbackSchema>) {
    return this.svc.rollback(ws, id, body.toRevisionId, u, m);
  }

  @Post(':id/stop')
  @HttpCode(200)
  @RequirePermission('deployment:write')
  stop(@Param('workspaceId', ParseUUIDPipe) ws: string, @Param('id', ParseUUIDPipe) id: string, @CurrentUser() u: AuthUser) {
    return this.svc.setRunning(ws, id, false, u);
  }

  @Post(':id/start')
  @HttpCode(200)
  @RequirePermission('deployment:write')
  start(@Param('workspaceId', ParseUUIDPipe) ws: string, @Param('id', ParseUUIDPipe) id: string, @CurrentUser() u: AuthUser) {
    return this.svc.setRunning(ws, id, true, u);
  }

  @Post(':id/keys')
  @RequirePermission('deployment:write')
  createKey(@Param('workspaceId', ParseUUIDPipe) ws: string, @Param('id', ParseUUIDPipe) id: string, @CurrentUser() u: AuthUser, @Body(new ZodPipe(CreateEndpointKeySchema)) body: z.infer<typeof CreateEndpointKeySchema>) {
    return this.svc.createKey(ws, id, body.name, u);
  }

  @Delete(':id/keys/:keyId')
  @HttpCode(204)
  @RequirePermission('deployment:write')
  revokeKey(@Param('workspaceId', ParseUUIDPipe) ws: string, @Param('id', ParseUUIDPipe) id: string, @Param('keyId', ParseUUIDPipe) kid: string, @CurrentUser() u: AuthUser) {
    return this.svc.revokeKey(ws, id, kid, u);
  }

  @Post(':id/batch')
  @RequirePermission('deployment:write')
  @UseInterceptors(
    FileInterceptor('file', {
      storage: diskStorage({ destination: tmpdir(), filename: (_r, _f, cb) => cb(null, `mf-batch-${randomUUID()}`) }),
      limits: { fileSize: loadConfig().MAX_UPLOAD_MB * 1024 * 1024, files: 1 },
    }),
  )
  batch(@Param('workspaceId', ParseUUIDPipe) ws: string, @Param('id', ParseUUIDPipe) id: string, @CurrentUser() u: AuthUser, @UploadedFile() file: Express.Multer.File) {
    if (!file) throw new BadRequestException('Thiếu tệp dữ liệu');
    return this.svc.createBatch(ws, id, file, u);
  }

  @Get(':id/batch')
  @RequirePermission('deployment:read')
  batches(@Param('workspaceId', ParseUUIDPipe) ws: string, @Param('id', ParseUUIDPipe) id: string) {
    return this.svc.batches(ws, id);
  }

  @Get(':id/batch/:batchId/download')
  @RequirePermission('deployment:read')
  batchDownload(@Param('workspaceId', ParseUUIDPipe) ws: string, @Param('id', ParseUUIDPipe) id: string, @Param('batchId', ParseUUIDPipe) bid: string, @CurrentUser() u: AuthUser) {
    return this.svc.batchDownload(ws, id, bid, u);
  }
}

/** Public inference API used by customer applications: POST /api/v1/predict/:slug with x-api-key. */
@Controller('predict')
export class PredictController {
  constructor(private readonly svc: DeploymentsService) {}

  @Public()
  @Throttle({ default: { limit: 6000, ttl: 60_000 } })
  @Post(':slug')
  @HttpCode(200)
  predict(@Param('slug', new ZodPipe(SlugSchema)) slug: string, @Headers('x-api-key') apiKey: string | undefined, @Headers('authorization') auth: string | undefined, @Body(new ZodPipe(PredictSchema)) body: z.infer<typeof PredictSchema>) {
    return this.svc.predict(slug, apiKey ?? auth?.replace(/^Bearer\s+/i, ''), body.records);
  }
}

@Module({ controllers: [DeploymentsController, PredictController], providers: [DeploymentsService], exports: [DeploymentsService] })
export class DeploymentsModule {}
