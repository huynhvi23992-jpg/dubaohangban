import { BadRequestException, ForbiddenException, HttpException, HttpStatus, Inject, Injectable, NotFoundException, UnauthorizedException } from '@nestjs/common';
import { Deployment, DeploymentRevision, Prisma } from '@prisma/client';
import { Redis } from 'ioredis';
import { randomUUID } from 'node:crypto';
import { unlink } from 'node:fs/promises';
import { Counter, Histogram, register } from 'prom-client';
import { z } from 'zod';
import { CreateDeploymentSchema, hasPermission, redactObject, Role } from '@modelforge/shared';
import { AuditService } from '../audit/audit.service';
import { correlationId } from '../common/context';
import { AuthUser, MembershipCtx } from '../common/decorators';
import { randomToken, safeEqual, sha256 } from '../common/security';
import { FORMATS, sniffFormat } from '../datasets/datasets.service';
import { MlClient } from '../ml/ml-client.service';
import { PrismaService } from '../prisma/prisma.service';
import { QUEUES, QueueService } from '../queue/queue.module';
import { REDIS } from '../redis/redis.module';
import { StorageService } from '../storage/storage.service';
import { slugify } from '../workspaces/workspaces.service';

const metric = <T>(name: string, make: () => T): T => (register.getSingleMetric(name) as T) ?? make();
const predictionCounter = metric('mf_predictions_total', () => new Counter({ name: 'mf_predictions_total', help: 'Prediction requests', labelNames: ['deployment', 'status'] }));
const predictionLatency = metric(
  'mf_prediction_latency_seconds',
  () => new Histogram({ name: 'mf_prediction_latency_seconds', help: 'Prediction latency', labelNames: ['deployment'], buckets: [0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5] }),
);

export const DRIFT_SAMPLE_KEY = (deploymentId: string) => `mf:drift:${deploymentId}`;
const DRIFT_SAMPLE_SIZE = 2000;

@Injectable()
export class DeploymentsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly ml: MlClient,
    private readonly storage: StorageService,
    private readonly queues: QueueService,
    @Inject(REDIS) private readonly redis: Redis,
  ) {}

  list(workspaceId: string) {
    return this.prisma.deployment.findMany({
      where: { workspaceId },
      orderBy: { updatedAt: 'desc' },
      include: { revisions: { orderBy: { revision: 'desc' }, take: 3, include: { modelVersion: { select: { id: true, version: true, algorithm: true, registeredModel: { select: { name: true } } } } } } },
    });
  }

  async get(workspaceId: string, id: string) {
    const d = await this.prisma.deployment.findFirst({
      where: { id, workspaceId },
      include: {
        revisions: { orderBy: { revision: 'desc' }, include: { modelVersion: { select: { id: true, version: true, algorithm: true, metrics: true, signature: true, registeredModel: { select: { name: true } } } } } },
        apiKeys: { where: { revokedAt: null }, select: { id: true, name: true, prefix: true, last4: true, lastUsedAt: true, createdAt: true } },
      },
    });
    if (!d) throw new NotFoundException('Không tìm thấy deployment');
    return d;
  }

  private async newRevision(d: Deployment, modelVersionId: string, actorId: string) {
    const last = await this.prisma.deploymentRevision.findFirst({ where: { deploymentId: d.id }, orderBy: { revision: 'desc' }, select: { revision: true } });
    const pending = await this.prisma.deploymentRevision.count({ where: { deploymentId: d.id, status: 'PENDING_APPROVAL' } });
    if (pending) throw new BadRequestException('Đã có một phiên bản đang chờ duyệt');
    const rev = await this.prisma.deploymentRevision.create({
      data: { deploymentId: d.id, revision: (last?.revision ?? 0) + 1, modelVersionId, requestedById: actorId, status: 'PENDING_APPROVAL' },
    });
    if (d.environment === 'STAGING') return this.activate(d, rev, actorId, 'auto-approved (staging)');
    await this.prisma.alert.create({
      data: { workspaceId: d.workspaceId, deploymentId: d.id, severity: 'INFO', type: 'approval_required', message: `Deployment "${d.name}" rev ${rev.revision} cần được duyệt trước khi lên production` },
    });
    return rev;
  }

  async create(workspaceId: string, actor: AuthUser, input: z.infer<typeof CreateDeploymentSchema>) {
    const mv = await this.prisma.modelVersion.findFirst({ where: { id: input.modelVersionId, registeredModel: { workspaceId } } });
    if (!mv) throw new NotFoundException('Không tìm thấy phiên bản mô hình');
    if (mv.stage === 'ARCHIVED') throw new BadRequestException('Không thể triển khai phiên bản đã lưu trữ');
    const d = await this.prisma.deployment.create({
      data: {
        workspaceId,
        name: input.name,
        slug: `${slugify(input.name)}-${randomToken(5).toLowerCase().replace(/[^a-z0-9]/g, 'x')}`,
        environment: input.environment,
        rateLimitPerMinute: input.rateLimitPerMinute,
        logPayloads: input.logPayloads,
        createdById: actor.id,
      },
    });
    await this.audit.record({ workspaceId, actorId: actor.id, action: 'deployment.created', resourceType: 'deployment', resourceId: d.id, metadata: { environment: d.environment, modelVersionId: mv.id } });
    await this.newRevision(d, mv.id, actor.id);
    return this.get(workspaceId, d.id);
  }

  async deployVersion(workspaceId: string, deploymentId: string, modelVersionId: string, actor: AuthUser) {
    const d = await this.get(workspaceId, deploymentId);
    const mv = await this.prisma.modelVersion.findFirst({ where: { id: modelVersionId, registeredModel: { workspaceId } } });
    if (!mv) throw new NotFoundException('Không tìm thấy phiên bản mô hình');
    const rev = await this.newRevision(d, mv.id, actor.id);
    await this.audit.record({ workspaceId, actorId: actor.id, action: 'deployment.revision_requested', resourceType: 'deployment', resourceId: d.id, metadata: { revision: rev.revision, modelVersionId } });
    return this.get(workspaceId, d.id);
  }

  private async activate(d: Deployment, rev: DeploymentRevision, actorId: string, comment?: string) {
    return this.prisma.$transaction(async (tx) => {
      await tx.deploymentRevision.updateMany({ where: { deploymentId: d.id, status: 'ACTIVE' }, data: { status: 'SUPERSEDED' } });
      const activated = await tx.deploymentRevision.update({
        where: { id: rev.id },
        data: { status: 'ACTIVE', activatedAt: new Date(), reviewedById: actorId, reviewedAt: new Date(), reviewComment: comment },
      });
      await tx.deployment.update({ where: { id: d.id }, data: { status: 'ACTIVE', activeRevisionId: rev.id } });
      await tx.modelVersion.update({ where: { id: rev.modelVersionId }, data: { stage: d.environment === 'PRODUCTION' ? 'PRODUCTION' : 'STAGING' } });
      return activated;
    });
  }

  /** Human-in-the-loop gate: four-eyes approval for production revisions. */
  async review(workspaceId: string, deploymentId: string, revisionId: string, approve: boolean, comment: string | undefined, actor: AuthUser) {
    const d = await this.get(workspaceId, deploymentId);
    const rev = await this.prisma.deploymentRevision.findFirst({ where: { id: revisionId, deploymentId: d.id } });
    if (!rev || rev.status !== 'PENDING_APPROVAL') throw new BadRequestException('Phiên bản không ở trạng thái chờ duyệt');
    if (rev.requestedById === actor.id) throw new ForbiddenException('Người yêu cầu không thể tự duyệt (nguyên tắc 4 mắt)');
    if (approve) {
      await this.activate(d, rev, actor.id, comment);
    } else {
      await this.prisma.deploymentRevision.update({ where: { id: rev.id }, data: { status: 'REJECTED', reviewedById: actor.id, reviewedAt: new Date(), reviewComment: comment } });
    }
    await this.audit.record({ workspaceId, actorId: actor.id, action: approve ? 'deployment.approved' : 'deployment.rejected', resourceType: 'deployment', resourceId: d.id, metadata: { revision: rev.revision, comment } });
    return this.get(workspaceId, d.id);
  }

  async rollback(workspaceId: string, deploymentId: string, toRevisionId: string | undefined, actor: AuthUser, membership: MembershipCtx) {
    const d = await this.get(workspaceId, deploymentId);
    if (d.environment === 'PRODUCTION' && !hasPermission(membership.role as Role, 'deployment:approve')) throw new ForbiddenException('Cần quyền duyệt để rollback production');
    const current = d.revisions.find((r) => r.status === 'ACTIVE');
    const target = toRevisionId ? d.revisions.find((r) => r.id === toRevisionId) : d.revisions.find((r) => r.status === 'SUPERSEDED');
    if (!current || !target || target.id === current.id || !['SUPERSEDED', 'ROLLED_BACK'].includes(target.status)) throw new BadRequestException('Không có phiên bản trước đó để rollback');
    await this.prisma.$transaction([
      this.prisma.deploymentRevision.update({ where: { id: current.id }, data: { status: 'ROLLED_BACK' } }),
      this.prisma.deploymentRevision.update({ where: { id: target.id }, data: { status: 'ACTIVE', activatedAt: new Date() } }),
      this.prisma.deployment.update({ where: { id: d.id }, data: { activeRevisionId: target.id, status: 'ACTIVE' } }),
    ]);
    await this.audit.record({ workspaceId, actorId: actor.id, action: 'deployment.rolled_back', resourceType: 'deployment', resourceId: d.id, metadata: { from: current.revision, to: target.revision } });
    return this.get(workspaceId, d.id);
  }

  async setRunning(workspaceId: string, deploymentId: string, running: boolean, actor: AuthUser) {
    const d = await this.get(workspaceId, deploymentId);
    if (running && !d.activeRevisionId) throw new BadRequestException('Chưa có phiên bản nào được duyệt');
    await this.prisma.deployment.update({ where: { id: d.id }, data: { status: running ? 'ACTIVE' : 'STOPPED' } });
    await this.audit.record({ workspaceId, actorId: actor.id, action: running ? 'deployment.started' : 'deployment.stopped', resourceType: 'deployment', resourceId: d.id });
    return this.get(workspaceId, d.id);
  }

  async update(workspaceId: string, deploymentId: string, data: { rateLimitPerMinute?: number; logPayloads?: boolean }, actor: AuthUser) {
    await this.get(workspaceId, deploymentId);
    await this.prisma.deployment.update({ where: { id: deploymentId }, data });
    await this.audit.record({ workspaceId, actorId: actor.id, action: 'deployment.updated', resourceType: 'deployment', resourceId: deploymentId, metadata: data });
    return this.get(workspaceId, deploymentId);
  }

  // ── endpoint API keys ──────────────────────────────────────────────────

  async createKey(workspaceId: string, deploymentId: string, name: string, actor: AuthUser) {
    const d = await this.get(workspaceId, deploymentId);
    const prefix = randomToken(6).replace(/[^A-Za-z0-9]/g, 'x').slice(0, 8);
    const secret = randomToken(32).replace(/[^A-Za-z0-9]/g, 'x');
    const env = d.environment === 'PRODUCTION' ? 'live' : 'test';
    const plaintext = `mf_${env}_${prefix}${secret}`;
    const key = await this.prisma.endpointApiKey.create({ data: { deploymentId: d.id, name, prefix, keyHash: sha256(secret), last4: secret.slice(-4), createdById: actor.id } });
    await this.audit.record({ workspaceId, actorId: actor.id, action: 'endpoint_key.created', resourceType: 'endpoint_key', resourceId: key.id });
    // The plaintext is returned exactly once and never stored.
    return { id: key.id, name: key.name, apiKey: plaintext, preview: `mf_${env}_${prefix}…${key.last4}` };
  }

  async revokeKey(workspaceId: string, deploymentId: string, keyId: string, actor: AuthUser) {
    await this.get(workspaceId, deploymentId);
    const res = await this.prisma.endpointApiKey.updateMany({ where: { id: keyId, deploymentId, revokedAt: null }, data: { revokedAt: new Date() } });
    if (!res.count) throw new NotFoundException('Không tìm thấy khoá');
    await this.audit.record({ workspaceId, actorId: actor.id, action: 'endpoint_key.revoked', resourceType: 'endpoint_key', resourceId: keyId });
  }

  private async authenticate(slug: string, rawKey: string | undefined) {
    const m = rawKey ? /^mf_(live|test)_([A-Za-z0-9]{8})([A-Za-z0-9]{20,})$/.exec(rawKey) : null;
    if (!m) throw new UnauthorizedException('Thiếu hoặc sai API key');
    const key = await this.prisma.endpointApiKey.findUnique({ where: { prefix: m[2] }, include: { deployment: true } });
    if (!key || key.revokedAt || key.deployment.slug !== slug || !safeEqual(key.keyHash, sha256(m[3]))) throw new UnauthorizedException('API key không hợp lệ');
    return key;
  }

  private async rateLimit(deploymentId: string, keyId: string, limit: number) {
    const window = Math.floor(Date.now() / 60_000);
    const k = `mf:rl:${deploymentId}:${keyId}:${window}`;
    const count = await this.redis.incr(k);
    if (count === 1) await this.redis.expire(k, 65);
    if (count > limit) throw new HttpException({ message: 'Vượt giới hạn tốc độ', error: 'rate_limited', details: { limitPerMinute: limit, retryAfterSec: 60 - (Math.floor(Date.now() / 1000) % 60) } }, HttpStatus.TOO_MANY_REQUESTS);
    return { limit, remaining: Math.max(0, limit - count) };
  }

  /** Real-time prediction endpoint (API-key auth, rate-limited, logged, monitored). */
  async predict(slug: string, rawKey: string | undefined, records: Record<string, unknown>[]) {
    const started = Date.now();
    const key = await this.authenticate(slug, rawKey);
    const d = key.deployment;
    let status = 200;
    let error: string | undefined;
    let output: unknown;
    let revisionId: string | null = d.activeRevisionId;
    try {
      if (d.status !== 'ACTIVE' || !d.activeRevisionId) throw new HttpException({ message: 'Endpoint chưa hoạt động', error: 'not_active' }, HttpStatus.SERVICE_UNAVAILABLE);
      const rl = await this.rateLimit(d.id, key.id, d.rateLimitPerMinute);
      const rev = await this.prisma.deploymentRevision.findUniqueOrThrow({ where: { id: d.activeRevisionId }, include: { modelVersion: true } });
      revisionId = rev.id;
      const mv = rev.modelVersion;
      const res = await this.ml.predict(this.storage.uri(mv.artifactKey), mv.artifactSha256, records);
      output = res.predictions;
      void this.sampleForDrift(d.id, records);
      return { predictions: res.predictions, model: { version: mv.version, revision: rev.revision }, rateLimit: rl, correlationId: correlationId() };
    } catch (err) {
      status = err instanceof HttpException ? err.getStatus() : 502;
      error = (err as Error).message.slice(0, 500);
      throw err instanceof HttpException ? err : new HttpException({ message: 'Lỗi khi dự đoán', error: 'prediction_failed' }, HttpStatus.BAD_GATEWAY);
    } finally {
      const latencyMs = Date.now() - started;
      predictionCounter.inc({ deployment: d.slug, status: String(status) });
      predictionLatency.observe({ deployment: d.slug }, latencyMs / 1000);
      void this.prisma.predictionLog
        .create({
          data: {
            deploymentId: d.id,
            revisionId,
            apiKeyId: key.id,
            statusCode: status,
            latencyMs,
            recordCount: records.length,
            input: d.logPayloads ? (redactObject(records.slice(0, 50)) as Prisma.InputJsonValue) : undefined,
            output: d.logPayloads && output ? (output as Prisma.InputJsonValue) : undefined,
            error,
            correlationId: correlationId(),
          },
        })
        .catch(() => undefined);
      void this.prisma.endpointApiKey.update({ where: { id: key.id }, data: { lastUsedAt: new Date() } }).catch(() => undefined);
    }
  }

  /** Keeps a bounded, short-lived reservoir of recent inputs (sensitive keys redacted) for drift checks. */
  private async sampleForDrift(deploymentId: string, records: Record<string, unknown>[]) {
    const k = DRIFT_SAMPLE_KEY(deploymentId);
    const payload = records.slice(0, 100).map((r) => JSON.stringify(redactObject(r)));
    await this.redis.multi().lpush(k, ...payload).ltrim(k, 0, DRIFT_SAMPLE_SIZE - 1).expire(k, 86_400).exec();
  }

  // ── batch prediction ───────────────────────────────────────────────────

  async createBatch(workspaceId: string, deploymentId: string, file: Express.Multer.File, actor: AuthUser) {
    const d = await this.get(workspaceId, deploymentId);
    const ext = (file.originalname.match(/\.[a-z0-9]+$/i)?.[0] ?? '').toLowerCase();
    try {
      if (!d.activeRevisionId) throw new BadRequestException('Deployment chưa có phiên bản hoạt động');
      if (!FORMATS[ext] || !(await sniffFormat(file.path, FORMATS[ext].format))) throw new BadRequestException('Tệp không hợp lệ');
      const id = randomUUID();
      const key = `workspaces/${workspaceId}/deployments/${d.id}/batch/${id}/input${ext}`;
      await this.storage.putFile(key, file.path, FORMATS[ext].mime);
      const job = await this.prisma.batchJob.create({ data: { id, deploymentId: d.id, inputKey: key, createdById: actor.id } });
      await this.queues.enqueue(QUEUES.batch, { workspaceId, batchId: job.id }, { actorId: actor.id, jobId: job.id });
      await this.audit.record({ workspaceId, actorId: actor.id, action: 'batch.created', resourceType: 'batch_job', resourceId: job.id });
      return job;
    } finally {
      await unlink(file.path).catch(() => undefined);
    }
  }

  async processBatch(workspaceId: string, batchId: string) {
    const job = await this.prisma.batchJob.findFirstOrThrow({ where: { id: batchId, deployment: { workspaceId } }, include: { deployment: true } });
    const rev = await this.prisma.deploymentRevision.findUniqueOrThrow({ where: { id: job.deployment.activeRevisionId as string }, include: { modelVersion: true } });
    const ext = job.inputKey.split('.').pop() as string;
    const outputKey = job.inputKey.replace(/input\.[a-z]+$/, 'predictions.csv');
    const existing = await this.ml.job(batchId).catch(() => null);
    if (!existing) {
      await this.ml.submitBatch({
        jobId: batchId,
        artifactUri: this.storage.uri(rev.modelVersion.artifactKey),
        artifactSha256: rev.modelVersion.artifactSha256,
        input: { uri: this.storage.uri(job.inputKey), format: FORMATS[`.${ext}`].format },
        outputUri: this.storage.uri(outputKey),
      });
    }
    await this.prisma.batchJob.update({ where: { id: batchId }, data: { status: 'RUNNING' } });
    for (;;) {
      const s = await this.ml.job(batchId);
      if (s.status === 'SUCCEEDED') {
        const result = s.result as { rowCount?: number };
        await this.prisma.batchJob.update({ where: { id: batchId }, data: { status: 'SUCCEEDED', progress: 1, outputKey, rowCount: result?.rowCount, finishedAt: new Date() } });
        return;
      }
      if (s.status === 'FAILED' || s.status === 'CANCELLED') {
        await this.prisma.batchJob.update({ where: { id: batchId }, data: { status: s.status, error: s.error, finishedAt: new Date() } });
        return;
      }
      await this.prisma.batchJob.update({ where: { id: batchId }, data: { progress: s.progress } });
      await new Promise((r) => setTimeout(r, 2000));
    }
  }

  async batches(workspaceId: string, deploymentId: string) {
    await this.get(workspaceId, deploymentId);
    return this.prisma.batchJob.findMany({ where: { deploymentId }, orderBy: { createdAt: 'desc' }, take: 50 });
  }

  async batchDownload(workspaceId: string, deploymentId: string, batchId: string, actor: AuthUser) {
    const job = await this.prisma.batchJob.findFirst({ where: { id: batchId, deploymentId, deployment: { workspaceId } } });
    if (!job?.outputKey) throw new NotFoundException('Kết quả chưa sẵn sàng');
    await this.audit.record({ workspaceId, actorId: actor.id, action: 'batch.downloaded', resourceType: 'batch_job', resourceId: batchId });
    return { url: await this.storage.presignedGet(job.outputKey, `predictions-${batchId}.csv`) };
  }
}
