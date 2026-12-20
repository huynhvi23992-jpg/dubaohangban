import { BadRequestException, Body, Controller, Delete, Get, HttpCode, Module, Param, ParseUUIDPipe, Post, UploadedFile, UseGuards, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { diskStorage } from 'multer';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { z } from 'zod';
import { ConnectDatasetSchema } from '@modelforge/shared';
import { AuthUser, CurrentUser, RequirePermission } from '../common/decorators';
import { ZodPipe } from '../common/zod.pipe';
import { loadConfig } from '../config/config';
import { WorkspaceGuard } from '../workspaces/workspace.guard';
import { DatasetsService, FORMATS } from './datasets.service';

const UploadMeta = z.object({ name: z.string().trim().min(1).max(120), datasetId: z.string().uuid().optional() });
const ProfileReq = z.object({ targetColumn: z.string().max(256).optional() });

@Controller('workspaces/:workspaceId/datasets')
@UseGuards(WorkspaceGuard)
export class DatasetsController {
  constructor(private readonly svc: DatasetsService) {}

  @Get()
  @RequirePermission('dataset:read')
  list(@Param('workspaceId', ParseUUIDPipe) ws: string) {
    return this.svc.list(ws);
  }

  @Post('upload')
  @RequirePermission('dataset:write')
  @UseInterceptors(
    FileInterceptor('file', {
      storage: diskStorage({ destination: tmpdir(), filename: (_req, _file, cb) => cb(null, `mf-upload-${randomUUID()}`) }),
      limits: { fileSize: loadConfig().MAX_UPLOAD_MB * 1024 * 1024, files: 1, fields: 5 },
      fileFilter: (_req, file, cb) => {
        const ext = (file.originalname.match(/\.[a-z0-9]+$/i)?.[0] ?? '').toLowerCase();
        cb(FORMATS[ext] ? null : new BadRequestException('Định dạng không được hỗ trợ (CSV, Excel, JSON, Parquet)'), Boolean(FORMATS[ext]));
      },
    }),
  )
  upload(@Param('workspaceId', ParseUUIDPipe) ws: string, @CurrentUser() u: AuthUser, @UploadedFile() file: Express.Multer.File, @Body(new ZodPipe(UploadMeta)) body: z.infer<typeof UploadMeta>) {
    if (!file) throw new BadRequestException('Thiếu tệp dữ liệu');
    return this.svc.upload(ws, u.id, file, body.name, body.datasetId);
  }

  @Post('connect')
  @RequirePermission('dataset:write')
  connect(@Param('workspaceId', ParseUUIDPipe) ws: string, @CurrentUser() u: AuthUser, @Body(new ZodPipe(ConnectDatasetSchema)) body: z.infer<typeof ConnectDatasetSchema>) {
    return this.svc.connect(ws, u.id, body);
  }

  @Get(':id')
  @RequirePermission('dataset:read')
  get(@Param('workspaceId', ParseUUIDPipe) ws: string, @Param('id', ParseUUIDPipe) id: string) {
    return this.svc.get(ws, id);
  }

  @Get('versions/:versionId/profile')
  @RequirePermission('dataset:read')
  profile(@Param('workspaceId', ParseUUIDPipe) ws: string, @Param('versionId', ParseUUIDPipe) vid: string, @CurrentUser() u: AuthUser) {
    return this.svc.profile(ws, vid, u.id);
  }

  @Post('versions/:versionId/profile')
  @HttpCode(202)
  @RequirePermission('dataset:write')
  reprofile(@Param('workspaceId', ParseUUIDPipe) ws: string, @Param('versionId', ParseUUIDPipe) vid: string, @CurrentUser() u: AuthUser, @Body(new ZodPipe(ProfileReq)) body: z.infer<typeof ProfileReq>) {
    return this.svc.requestProfile(ws, vid, u.id, body.targetColumn);
  }

  @Get('versions/:versionId/download')
  @RequirePermission('dataset:write')
  download(@Param('workspaceId', ParseUUIDPipe) ws: string, @Param('versionId', ParseUUIDPipe) vid: string, @CurrentUser() u: AuthUser) {
    return this.svc.downloadUrl(ws, vid, u.id);
  }

  @Delete(':id')
  @HttpCode(204)
  @RequirePermission('dataset:write')
  remove(@Param('workspaceId', ParseUUIDPipe) ws: string, @Param('id', ParseUUIDPipe) id: string, @CurrentUser() u: AuthUser) {
    return this.svc.remove(ws, id, u.id);
  }
}

@Module({ controllers: [DatasetsController], providers: [DatasetsService], exports: [DatasetsService] })
export class DatasetsModule {}
