import { BadRequestException, Body, Controller, Delete, Get, HttpCode, Injectable, Module, NotFoundException, Param, ParseUUIDPipe, Post, UseGuards } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { CreateSalesForecastSchema, type CreateSalesForecast } from '@modelforge/shared';
import { AuditService } from '../audit/audit.service';
import { AuthUser, CurrentUser, RequirePermission } from '../common/decorators';
import { ZodPipe } from '../common/zod.pipe';
import { DatasetsModule } from '../datasets/datasets.controller';
import { DatasetsService } from '../datasets/datasets.service';
import { MlClient, MlServiceError } from '../ml/ml-client.service';
import { PrismaService } from '../prisma/prisma.service';
import { StorageService } from '../storage/storage.service';
import { WorkspaceGuard } from '../workspaces/workspace.guard';

interface ForecastResult {
  dataStart: string;
  dataEnd: string;
  forecastDates: string[];
  method: string;
  methodLabel: string;
  seriesCount: number;
  totals: { forecastTotal: number; last7Total: number; low?: number; high?: number };
  series?: { key: string; name: string; stock80?: number }[];
  backtest: { scores: Record<string, { weeklyWape: number; totalError: number }>; stockCoverage?: number | null };
}

const LIST_SELECT = { id: true, name: true, status: true, params: true, summary: true, error: true, createdAt: true, datasetVersionId: true } as const;

@Injectable()
export class ForecastsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly datasets: DatasetsService,
    private readonly storage: StorageService,
    private readonly ml: MlClient,
    private readonly audit: AuditService,
  ) {}

  list(workspaceId: string) {
    return this.prisma.salesForecast.findMany({ where: { workspaceId }, orderBy: { createdAt: 'desc' }, take: 100, select: { ...LIST_SELECT, datasetVersion: { select: { version: true, dataset: { select: { id: true, name: true } } } } } });
  }

  async get(workspaceId: string, id: string) {
    const f = await this.prisma.salesForecast.findFirst({ where: { id, workspaceId }, include: { datasetVersion: { select: { version: true, dataset: { select: { id: true, name: true } } } } } });
    if (!f) throw new NotFoundException('Không tìm thấy bản dự báo');
    return f;
  }

  async create(workspaceId: string, actorId: string, input: CreateSalesForecast) {
    const v = await this.datasets.version(workspaceId, input.datasetVersionId);
    const params = { level: input.level, horizon: input.horizon, excludeZeroPrice: input.excludeZeroPrice, subtractReturns: input.subtractReturns, maxUnitsPerOrder: input.maxUnitsPerOrder };
    const rec = await this.prisma.salesForecast.create({ data: { workspaceId, datasetVersionId: v.id, name: input.name, params, createdById: actorId } });
    try {
      const result = await this.ml.salesForecast(this.storage.uri(v.storageKey), v.format, params);
      const r = result as unknown as ForecastResult;
      const score = r.backtest?.scores?.[r.method];
      const summary = {
        dataStart: r.dataStart,
        dataEnd: r.dataEnd,
        forecastFrom: r.forecastDates?.[0],
        forecastTo: r.forecastDates?.[r.forecastDates.length - 1],
        forecastTotal: r.totals?.forecastTotal,
        last7Total: r.totals?.last7Total,
        seriesCount: r.seriesCount,
        method: r.method,
        methodLabel: r.methodLabel,
        weeklyWape: score?.weeklyWape,
        totalError: score?.totalError,
        forecastLow: r.totals?.low,
        forecastHigh: r.totals?.high,
        stockCoverage: r.backtest?.stockCoverage ?? null,
      };
      const done = await this.prisma.salesForecast.update({ where: { id: rec.id }, data: { status: 'SUCCEEDED', result: result as Prisma.InputJsonValue, summary } });
      await this.audit.record({ workspaceId, actorId, action: 'forecast.created', resourceType: 'sales_forecast', resourceId: rec.id, metadata: { datasetVersionId: v.id, ...params, seriesCount: r.seriesCount } });
      return done;
    } catch (err) {
      const detail = err instanceof MlServiceError && err.status === 400 ? String((err.body as { detail?: string })?.detail ?? '').slice(0, 500) : '';
      const message = detail || 'Không tính được dự báo, vui lòng thử lại sau';
      await this.prisma.salesForecast.update({ where: { id: rec.id }, data: { status: 'FAILED', error: message } });
      await this.audit.record({ workspaceId, actorId, action: 'forecast.created', outcome: 'failure', resourceType: 'sales_forecast', resourceId: rec.id, metadata: { datasetVersionId: v.id } });
      if (detail) throw new BadRequestException({ message: `Không tính được dự báo: ${detail}`, error: 'forecast_failed', forecastId: rec.id });
      throw err;
    }
  }

  async remove(workspaceId: string, id: string, actorId: string) {
    await this.get(workspaceId, id);
    await this.prisma.salesForecast.delete({ where: { id } });
    await this.audit.record({ workspaceId, actorId, action: 'forecast.deleted', resourceType: 'sales_forecast', resourceId: id });
  }
}

@Controller('workspaces/:workspaceId/forecasts')
@UseGuards(WorkspaceGuard)
export class ForecastsController {
  constructor(private readonly svc: ForecastsService) {}

  @Get()
  @RequirePermission('model:read')
  list(@Param('workspaceId', ParseUUIDPipe) ws: string) {
    return this.svc.list(ws);
  }

  @Post()
  @RequirePermission('training:run')
  create(@Param('workspaceId', ParseUUIDPipe) ws: string, @CurrentUser() u: AuthUser, @Body(new ZodPipe(CreateSalesForecastSchema)) body: CreateSalesForecast) {
    return this.svc.create(ws, u.id, body);
  }

  @Get(':id')
  @RequirePermission('model:read')
  get(@Param('workspaceId', ParseUUIDPipe) ws: string, @Param('id', ParseUUIDPipe) id: string) {
    return this.svc.get(ws, id);
  }

  @Delete(':id')
  @HttpCode(204)
  @RequirePermission('training:run')
  remove(@Param('workspaceId', ParseUUIDPipe) ws: string, @Param('id', ParseUUIDPipe) id: string, @CurrentUser() u: AuthUser) {
    return this.svc.remove(ws, id, u.id);
  }
}

@Module({ imports: [DatasetsModule], controllers: [ForecastsController], providers: [ForecastsService] })
export class ForecastsModule {}
