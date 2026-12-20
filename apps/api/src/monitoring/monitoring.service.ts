import { Controller, Get, Header, Inject, Injectable, Logger, Module, Param, ParseUUIDPipe, Post, Query, UseGuards } from '@nestjs/common';
import { AlertSeverity, Prisma } from '@prisma/client';
import { Redis } from 'ioredis';
import { collectDefaultMetrics, register } from 'prom-client';
import { z } from 'zod';
import { AuditService } from '../audit/audit.service';
import { AuthUser, CurrentUser, Public, RequirePermission } from '../common/decorators';
import { ZodPipe } from '../common/zod.pipe';
import { DRIFT_SAMPLE_KEY } from '../deployments/deployments.service';
import { MlClient } from '../ml/ml-client.service';
import { PrismaService } from '../prisma/prisma.service';
import { REDIS } from '../redis/redis.module';
import { StorageService } from '../storage/storage.service';
import { WorkspaceGuard } from '../workspaces/workspace.guard';

if (!register.getSingleMetric('process_cpu_user_seconds_total')) collectDefaultMetrics({ prefix: '' });

const WINDOW_MIN = 5;
const ERROR_RATE_ALERT = 0.05;

interface LatencyRow {
  requests: bigint;
  errors: bigint;
  p50: number | null;
  p95: number | null;
  p99: number | null;
}

@Injectable()
export class MonitoringService {
  private readonly logger = new Logger('Monitoring');

  constructor(
    private readonly prisma: PrismaService,
    private readonly ml: MlClient,
    private readonly storage: StorageService,
    private readonly audit: AuditService,
    @Inject(REDIS) private readonly redis: Redis,
  ) {}

  private async alert(workspaceId: string, deploymentId: string, severity: AlertSeverity, type: string, message: string) {
    const recent = await this.prisma.alert.findFirst({ where: { deploymentId, type, acknowledgedAt: null, createdAt: { gt: new Date(Date.now() - 3600_000) } } });
    if (!recent) await this.prisma.alert.create({ data: { workspaceId, deploymentId, severity, type, message } });
  }

  /** Worker (every 5 min): aggregate latency/error windows, check drift, raise alerts. */
  async snapshotAll(): Promise<number> {
    const deployments = await this.prisma.deployment.findMany({ where: { status: 'ACTIVE', activeRevisionId: { not: null } } });
    const windowEnd = new Date();
    const windowStart = new Date(windowEnd.getTime() - WINDOW_MIN * 60_000);
    for (const d of deployments) {
      try {
        const [row] = await this.prisma.$queryRaw<LatencyRow[]>`
          SELECT count(*)::bigint AS requests,
                 count(*) FILTER (WHERE "statusCode" >= 500)::bigint AS errors,
                 percentile_cont(0.5) WITHIN GROUP (ORDER BY "latencyMs") AS p50,
                 percentile_cont(0.95) WITHIN GROUP (ORDER BY "latencyMs") AS p95,
                 percentile_cont(0.99) WITHIN GROUP (ORDER BY "latencyMs") AS p99
          FROM "PredictionLog"
          WHERE "deploymentId" = ${d.id}::uuid AND "createdAt" >= ${windowStart} AND "createdAt" < ${windowEnd}`;
        const requests = Number(row?.requests ?? 0);
        const errors = Number(row?.errors ?? 0);

        let drift: Record<string, unknown> | null = null;
        const sample = await this.redis.lrange(DRIFT_SAMPLE_KEY(d.id), 0, -1);
        if (sample.length >= 100) {
          const rev = await this.prisma.deploymentRevision.findUnique({ where: { id: d.activeRevisionId as string }, include: { modelVersion: true } });
          if (rev) {
            drift = await this.ml.drift(this.storage.uri(rev.modelVersion.artifactKey), rev.modelVersion.artifactSha256, sample.map((s) => JSON.parse(s)));
            if (drift.datasetDrift) await this.alert(d.workspaceId, d.id, 'WARNING', 'data_drift', `Phát hiện drift dữ liệu trên "${d.name}": ${(drift.driftedFeatures as string[]).slice(0, 5).join(', ')}`);
          }
        }
        await this.prisma.monitoringSnapshot.create({
          data: { deploymentId: d.id, windowStart, windowEnd, requests, errors, p50LatencyMs: row?.p50, p95LatencyMs: row?.p95, p99LatencyMs: row?.p99, drift: (drift ?? undefined) as Prisma.InputJsonValue | undefined },
        });
        if (requests >= 20 && errors / requests > ERROR_RATE_ALERT) {
          await this.alert(d.workspaceId, d.id, 'CRITICAL', 'error_rate', `Tỷ lệ lỗi ${(100 * errors / requests).toFixed(1)}% trên "${d.name}" trong ${WINDOW_MIN} phút`);
        }
        const budget = await this.latencyBudget(d.activeRevisionId as string);
        if (row?.p95 && budget && row.p95 > budget) {
          await this.alert(d.workspaceId, d.id, 'WARNING', 'latency', `p95 ${Math.round(row.p95)}ms vượt ngân sách ${budget}ms trên "${d.name}"`);
        }
      } catch (err) {
        this.logger.error({ deploymentId: d.id, err: (err as Error).message }, 'snapshot_failed');
      }
    }
    return deployments.length;
  }

  private async latencyBudget(revisionId: string): Promise<number | null> {
    const rev = await this.prisma.deploymentRevision.findUnique({ where: { id: revisionId }, include: { modelVersion: { include: { run: { include: { plan: true } } } } } });
    const spec = rev?.modelVersion.run.plan.spec as { deployment?: { latencyBudgetMs?: number } } | undefined;
    return spec?.deployment?.latencyBudgetMs ?? null;
  }

  async deploymentMetrics(workspaceId: string, deploymentId: string, hours: number) {
    await this.prisma.deployment.findFirstOrThrow({ where: { id: deploymentId, workspaceId } });
    const since = new Date(Date.now() - hours * 3600_000);
    const series = await this.prisma.$queryRaw<{ bucket: Date; requests: bigint; errors: bigint; p50: number | null; p95: number | null }[]>`
      SELECT date_trunc('hour', "createdAt") AS bucket,
             count(*)::bigint AS requests,
             count(*) FILTER (WHERE "statusCode" >= 400)::bigint AS errors,
             percentile_cont(0.5) WITHIN GROUP (ORDER BY "latencyMs") AS p50,
             percentile_cont(0.95) WITHIN GROUP (ORDER BY "latencyMs") AS p95
      FROM "PredictionLog"
      WHERE "deploymentId" = ${deploymentId}::uuid AND "createdAt" >= ${since}
      GROUP BY 1 ORDER BY 1`;
    const drift = await this.prisma.monitoringSnapshot.findMany({
      where: { deploymentId, createdAt: { gte: since }, drift: { not: Prisma.AnyNull } },
      orderBy: { createdAt: 'asc' },
      select: { windowEnd: true, drift: true },
    });
    return {
      series: series.map((s) => ({ bucket: s.bucket, requests: Number(s.requests), errors: Number(s.errors), p50: s.p50, p95: s.p95 })),
      drift: drift.map((s) => ({ at: s.windowEnd, ...(s.drift as Record<string, unknown>) })),
      latestDrift: drift.at(-1)?.drift ?? null,
    };
  }

  async dashboard(workspaceId: string) {
    const since24h = new Date(Date.now() - 86_400_000);
    const [activeDeployments, recentRuns, alerts, models, predictions, usage] = await Promise.all([
      this.prisma.deployment.findMany({ where: { workspaceId, status: 'ACTIVE' }, select: { id: true, name: true, environment: true, slug: true } }),
      this.prisma.trainingRun.findMany({ where: { project: { workspaceId } }, orderBy: { createdAt: 'desc' }, take: 8, select: { id: true, status: true, progress: true, createdAt: true, project: { select: { id: true, name: true } } } }),
      this.prisma.alert.findMany({ where: { workspaceId, acknowledgedAt: null }, orderBy: { createdAt: 'desc' }, take: 10 }),
      this.prisma.registeredModel.count({ where: { workspaceId } }),
      this.prisma.$queryRaw<{ deploymentId: string; requests: bigint; errors: bigint; p95: number | null }[]>`
        SELECT l."deploymentId", count(*)::bigint AS requests, count(*) FILTER (WHERE l."statusCode" >= 400)::bigint AS errors,
               percentile_cont(0.95) WITHIN GROUP (ORDER BY l."latencyMs") AS p95
        FROM "PredictionLog" l JOIN "Deployment" d ON d.id = l."deploymentId"
        WHERE d."workspaceId" = ${workspaceId}::uuid AND l."createdAt" >= ${since24h}
        GROUP BY 1`,
      this.prisma.providerUsage.findMany({ where: { connection: { workspaceId }, period: new Date().toISOString().slice(0, 7) }, include: { connection: { select: { name: true, kind: true } } } }),
    ]);
    const byDeployment = new Map(predictions.map((p) => [p.deploymentId, p]));
    return {
      totals: {
        activeDeployments: activeDeployments.length,
        registeredModels: models,
        predictions24h: predictions.reduce((a, p) => a + Number(p.requests), 0),
        openAlerts: alerts.length,
      },
      deployments: activeDeployments.map((d) => {
        const p = byDeployment.get(d.id);
        const requests = Number(p?.requests ?? 0);
        return { ...d, requests24h: requests, errorRate: requests ? Number(p?.errors ?? 0) / requests : 0, p95LatencyMs: p?.p95 ?? null };
      }),
      recentRuns,
      alerts,
      providerUsage: usage.map((u) => ({ name: u.connection.name, kind: u.connection.kind, requests: u.requests, failures: u.failures, tokens: Number(u.promptTokens + u.completionTokens) })),
    };
  }

  async acknowledge(workspaceId: string, alertId: string, actor: AuthUser) {
    await this.prisma.alert.updateMany({ where: { id: alertId, workspaceId }, data: { acknowledgedAt: new Date(), acknowledgedBy: actor.id } });
    await this.audit.record({ workspaceId, actorId: actor.id, action: 'alert.acknowledged', resourceType: 'alert', resourceId: alertId });
  }
}

const MetricsQuery = z.object({ hours: z.coerce.number().int().min(1).max(24 * 30).default(24) });

@Controller('workspaces/:workspaceId')
@UseGuards(WorkspaceGuard)
export class MonitoringController {
  constructor(private readonly svc: MonitoringService) {}

  @Get('dashboard')
  @RequirePermission('monitoring:read')
  dashboard(@Param('workspaceId', ParseUUIDPipe) ws: string) {
    return this.svc.dashboard(ws);
  }

  @Get('deployments/:id/metrics')
  @RequirePermission('monitoring:read')
  metrics(@Param('workspaceId', ParseUUIDPipe) ws: string, @Param('id', ParseUUIDPipe) id: string, @Query(new ZodPipe(MetricsQuery)) q: z.infer<typeof MetricsQuery>) {
    return this.svc.deploymentMetrics(ws, id, q.hours);
  }

  @Post('alerts/:alertId/ack')
  @RequirePermission('deployment:write')
  ack(@Param('workspaceId', ParseUUIDPipe) ws: string, @Param('alertId', ParseUUIDPipe) id: string, @CurrentUser() u: AuthUser) {
    return this.svc.acknowledge(ws, id, u);
  }
}

/** Prometheus scrape endpoint (protect at the network layer / ingress). */
@Controller()
export class MetricsController {
  @Public()
  @Get('metrics')
  @Header('content-type', register.contentType)
  metrics() {
    return register.metrics();
  }
}

@Module({ controllers: [MonitoringController, MetricsController], providers: [MonitoringService], exports: [MonitoringService] })
export class MonitoringModule {}
