import { BadRequestException, Inject, Injectable, Logger, MessageEvent, NotFoundException } from '@nestjs/common';
import { ArtifactKind, Prisma } from '@prisma/client';
import { Redis } from 'ioredis';
import { Observable } from 'rxjs';
import { ModelSpec } from '@modelforge/shared';
import { AuditService } from '../audit/audit.service';
import { AuthUser } from '../common/decorators';
import { MlClient, MlJobStatus, MlServiceError } from '../ml/ml-client.service';
import { PrismaService } from '../prisma/prisma.service';
import { QUEUES, QueueService } from '../queue/queue.module';
import { REDIS } from '../redis/redis.module';
import { StorageService } from '../storage/storage.service';

const ARTIFACT_KINDS: Record<string, ArtifactKind> = {
  'train.py': 'TRAINING_CODE',
  'requirements.txt': 'REQUIREMENTS',
  'spec.json': 'SPEC',
  'model_card.md': 'MODEL_CARD',
  'evaluation_report.md': 'EVALUATION_REPORT',
  'deployment.yaml': 'DEPLOYMENT_CONFIG',
};

interface TrainResult {
  candidates: { algorithm: string; status: string; params?: Record<string, unknown>; metrics?: Record<string, unknown>; confusionMatrix?: unknown; featureImportance?: unknown[]; trainingTimeSec?: number; error?: string }[];
  best: { algorithm: string; params: Record<string, unknown>; validationMetrics: Record<string, unknown>; testMetrics: Record<string, unknown> };
  signature: Record<string, unknown>;
  artifact: { uri: string; sha256: string; sizeBytes: number };
  generated: Record<string, { uri: string; sha256: string; sizeBytes: number }>;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

@Injectable()
export class TrainingService {
  private readonly logger = new Logger('Training');

  constructor(
    private readonly prisma: PrismaService,
    private readonly queues: QueueService,
    private readonly ml: MlClient,
    private readonly storage: StorageService,
    private readonly audit: AuditService,
    @Inject(REDIS) private readonly redis: Redis,
  ) {}

  async start(workspaceId: string, projectId: string, planId: string, actor: AuthUser) {
    const plan = await this.prisma.modelPlan.findFirst({ where: { id: planId, project: { id: projectId, workspaceId } }, include: { project: { include: { datasetVersion: true } } } });
    if (!plan) throw new NotFoundException('Không tìm thấy kế hoạch');
    if (plan.project.datasetVersion.profileStatus !== 'SUCCEEDED') throw new BadRequestException('Dữ liệu chưa được phân tích xong');
    const active = await this.prisma.trainingRun.count({ where: { projectId, status: { in: ['QUEUED', 'RUNNING'] } } });
    if (active > 0) throw new BadRequestException('Dự án đang có một lần huấn luyện chạy');
    const spec = plan.spec as unknown as ModelSpec;
    const run = await this.prisma.trainingRun.create({
      data: { projectId, planId, datasetVersionId: plan.project.datasetVersionId, seed: spec.split?.seed ?? 42, status: 'QUEUED', queuedById: actor.id, message: 'Đang chờ worker' },
    });
    await this.prisma.modelProject.update({ where: { id: projectId }, data: { status: 'TRAINING' } });
    await this.queues.enqueue(QUEUES.train, { workspaceId, runId: run.id }, { actorId: actor.id, jobId: run.id, attempts: 5 });
    await this.audit.record({ workspaceId, actorId: actor.id, action: 'training.started', resourceType: 'training_run', resourceId: run.id, metadata: { planId, planVersion: plan.version, datasetVersionId: plan.project.datasetVersionId } });
    return run;
  }

  async get(workspaceId: string, runId: string) {
    const run = await this.prisma.trainingRun.findFirst({
      where: { id: runId, project: { workspaceId } },
      include: {
        candidates: { orderBy: { isBest: 'desc' } },
        plan: { select: { id: true, version: true, spec: true, source: true } },
        project: { select: { id: true, name: true } },
        modelVersions: { select: { id: true, version: true, registeredModelId: true } },
      },
    });
    if (!run) throw new NotFoundException('Không tìm thấy lần huấn luyện');
    return run;
  }

  async cancel(workspaceId: string, runId: string, actor: AuthUser) {
    const run = await this.get(workspaceId, runId);
    if (!['QUEUED', 'RUNNING'].includes(run.status)) throw new BadRequestException('Lần huấn luyện đã kết thúc');
    await this.ml.cancel(runId).catch(() => undefined);
    await this.prisma.trainingRun.update({ where: { id: runId }, data: { status: 'CANCELLED', finishedAt: new Date(), message: 'Đã huỷ bởi người dùng' } });
    await this.prisma.modelProject.update({ where: { id: run.projectId }, data: { status: 'PLANNED' } });
    await this.audit.record({ workspaceId, actorId: actor.id, action: 'training.cancelled', resourceType: 'training_run', resourceId: runId });
    return { status: 'CANCELLED' };
  }

  /** Server-sent events relayed from the ML service's Redis stream (works across API replicas). */
  events(workspaceId: string, runId: string): Observable<MessageEvent> {
    return new Observable<MessageEvent>((subscriber) => {
      const conn = this.redis.duplicate(); // blocking XREAD needs its own connection
      let closed = false;
      const stream = `mf:job:${runId}:events`;
      (async () => {
        await this.get(workspaceId, runId);
        let lastId = '0-0';
        while (!closed) {
          const res = (await conn.xread('COUNT', 100, 'BLOCK', 15_000, 'STREAMS', stream, lastId)) as [string, [string, string[]][]][] | null;
          if (!res) {
            subscriber.next({ type: 'ping', data: { ts: Date.now() } });
            const run = await this.prisma.trainingRun.findUnique({ where: { id: runId }, select: { status: true } });
            if (run && ['SUCCEEDED', 'FAILED', 'CANCELLED'].includes(run.status)) {
              subscriber.next({ type: 'status', data: run });
              break;
            }
            continue;
          }
          for (const [, entries] of res) {
            for (const [id, fields] of entries) {
              lastId = id;
              const idx = fields.indexOf('data');
              subscriber.next({ id, type: 'progress', data: idx >= 0 ? JSON.parse(fields[idx + 1]) : {} });
            }
          }
        }
        subscriber.complete();
      })().catch((err) => subscriber.error(err));
      return () => {
        closed = true;
        conn.disconnect();
      };
    });
  }

  /** Worker: submit to the ML service, mirror progress into Postgres, persist results. */
  async process(workspaceId: string, runId: string): Promise<void> {
    const run = await this.prisma.trainingRun.findFirstOrThrow({
      where: { id: runId, project: { workspaceId } },
      include: { plan: true, datasetVersion: true, project: true },
    });
    if (['SUCCEEDED', 'FAILED', 'CANCELLED'].includes(run.status)) return;

    let status: MlJobStatus | null = await this.ml.job(runId).catch((e: MlServiceError) => (e.status === 404 ? null : Promise.reject(e)));
    if (!status) {
      await this.ml.submitTraining({
        runId,
        spec: run.plan.spec,
        dataset: { uri: this.storage.uri(run.datasetVersion.storageKey), format: run.datasetVersion.format },
        outputPrefix: this.storage.uri(`workspaces/${workspaceId}/projects/${run.projectId}/runs/${runId}`),
      });
      await this.prisma.trainingRun.update({ where: { id: runId }, data: { status: 'RUNNING', startedAt: new Date(), message: 'Đã gửi tới ML worker' } });
    }

    for (;;) {
      status = await this.ml.job(runId);
      const current = await this.prisma.trainingRun.findUniqueOrThrow({ where: { id: runId }, select: { status: true } });
      if (current.status === 'CANCELLED') return;
      if (status.status === 'RUNNING' || status.status === 'QUEUED') {
        await this.prisma.trainingRun.update({ where: { id: runId }, data: { status: 'RUNNING', progress: status.progress, message: status.message } });
        await sleep(3_000);
        continue;
      }
      break;
    }

    if (status.status === 'SUCCEEDED' && status.result) {
      await this.persistResult(workspaceId, run.projectId, run.project.name, runId, run.datasetVersionId, status.result as unknown as TrainResult);
      return;
    }
    await this.prisma.trainingRun.update({ where: { id: runId }, data: { status: status.status === 'CANCELLED' ? 'CANCELLED' : 'FAILED', error: status.error ?? null, finishedAt: new Date(), message: status.message } });
    await this.prisma.modelProject.update({ where: { id: run.projectId }, data: { status: status.status === 'CANCELLED' ? 'PLANNED' : 'FAILED' } });
    await this.audit.record({ workspaceId, action: 'training.finished', resourceType: 'training_run', resourceId: runId, outcome: 'failure', metadata: { error: status.error } });
  }

  private async persistResult(workspaceId: string, projectId: string, projectName: string, runId: string, datasetVersionId: string, r: TrainResult) {
    await this.prisma.$transaction(async (tx) => {
      await tx.modelCandidate.deleteMany({ where: { runId } });
      await tx.modelCandidate.createMany({
        data: r.candidates.map((c) => ({
          runId,
          algorithm: c.algorithm,
          status: c.status,
          params: (c.params ?? {}) as Prisma.InputJsonValue,
          metrics: (c.metrics ?? {}) as Prisma.InputJsonValue,
          confusionMatrix: (c.confusionMatrix ?? undefined) as Prisma.InputJsonValue | undefined,
          featureImportance: (c.featureImportance ?? []) as Prisma.InputJsonValue,
          trainingTimeSec: c.trainingTimeSec,
          error: c.error,
          isBest: c.algorithm === r.best.algorithm && c.status === 'ok',
        })),
      });
      const latest = await tx.generatedArtifact.findFirst({ where: { projectId }, orderBy: { version: 'desc' }, select: { version: true } });
      const version = (latest?.version ?? 0) + 1;
      const files = [
        ...Object.entries(r.generated).map(([name, f]) => ({ name, kind: ARTIFACT_KINDS[name] ?? 'SPEC', ...f })),
        { name: 'model.joblib', kind: 'MODEL_BINARY' as ArtifactKind, ...r.artifact },
      ];
      await tx.generatedArtifact.createMany({
        data: files.map((f) => ({ projectId, runId, kind: f.kind, name: f.name, version, storageKey: this.storage.keyFromUri(f.uri), sha256: f.sha256, sizeBytes: f.sizeBytes })),
      });
      const registered = await tx.registeredModel.upsert({
        where: { workspaceId_name: { workspaceId, name: projectName } },
        create: { workspaceId, projectId, name: projectName },
        update: {},
      });
      const lastVersion = await tx.modelVersion.findFirst({ where: { registeredModelId: registered.id }, orderBy: { version: 'desc' }, select: { version: true } });
      await tx.modelVersion.create({
        data: {
          registeredModelId: registered.id,
          version: (lastVersion?.version ?? 0) + 1,
          runId,
          datasetVersionId,
          algorithm: r.best.algorithm,
          params: r.best.params as Prisma.InputJsonValue,
          metrics: { validation: r.best.validationMetrics, test: r.best.testMetrics } as Prisma.InputJsonValue,
          signature: r.signature as Prisma.InputJsonValue,
          artifactKey: this.storage.keyFromUri(r.artifact.uri),
          artifactSha256: r.artifact.sha256,
        },
      });
      await tx.trainingRun.update({ where: { id: runId }, data: { status: 'SUCCEEDED', progress: 1, finishedAt: new Date(), message: 'Hoàn tất', result: r as unknown as Prisma.InputJsonValue } });
      await tx.modelProject.update({ where: { id: projectId }, data: { status: 'TRAINED' } });
    });
    await this.audit.record({ workspaceId, action: 'training.finished', resourceType: 'training_run', resourceId: runId, metadata: { best: r.best.algorithm, artifactSha256: r.artifact.sha256 } });
  }

  async comparison(workspaceId: string, projectId: string) {
    const run = await this.prisma.trainingRun.findFirst({
      where: { projectId, project: { workspaceId }, status: 'SUCCEEDED' },
      orderBy: { createdAt: 'desc' },
      include: { candidates: true, plan: { select: { spec: true } }, modelVersions: { select: { id: true, version: true } } },
    });
    if (!run) return { run: null, candidates: [], primaryMetric: null };
    const spec = run.plan.spec as unknown as ModelSpec;
    const result = run.result as Record<string, unknown> | null;
    return {
      run: { id: run.id, createdAt: run.createdAt, finishedAt: run.finishedAt, seed: run.seed, dataSplit: result?.dataSplit, versions: result?.versions },
      primaryMetric: spec.metrics.primary,
      problemType: spec.problemType,
      best: result?.best ?? null,
      modelVersion: run.modelVersions[0] ?? null,
      candidates: run.candidates,
    };
  }

  async artifacts(workspaceId: string, runId: string) {
    await this.get(workspaceId, runId);
    return this.prisma.generatedArtifact.findMany({ where: { runId }, orderBy: { name: 'asc' }, select: { id: true, kind: true, name: true, version: true, sha256: true, sizeBytes: true, createdAt: true } });
  }

  async artifactContent(workspaceId: string, runId: string, artifactId: string, actor: AuthUser) {
    const a = await this.prisma.generatedArtifact.findFirst({ where: { id: artifactId, runId, project: { workspaceId } } });
    if (!a) throw new NotFoundException('Không tìm thấy artifact');
    await this.audit.record({ workspaceId, actorId: actor.id, action: 'artifact.accessed', resourceType: 'artifact', resourceId: a.id, metadata: { kind: a.kind } });
    if (a.kind === 'MODEL_BINARY') return { name: a.name, url: await this.storage.presignedGet(a.storageKey, a.name) };
    return { name: a.name, kind: a.kind, content: await this.storage.getText(a.storageKey) };
  }
}
