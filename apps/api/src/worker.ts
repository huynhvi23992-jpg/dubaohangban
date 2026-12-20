import './tracing';
import 'reflect-metadata';
import { Logger, Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { Job, UnrecoverableError, Worker } from 'bullmq';
import { randomUUID } from 'node:crypto';
import { CORE_MODULES } from './app.module';
import { runWithContext } from './common/context';
import { loadConfig } from './config/config';
import { DatasetsService } from './datasets/datasets.service';
import { DeploymentsService } from './deployments/deployments.service';
import { MonitoringService } from './monitoring/monitoring.service';
import { PlannerService } from './planning/planner.service';
import { ProjectsService } from './projects/projects.service';
import { ProvidersService } from './providers/providers.service';
import { JobEnvelope, QUEUES, QueueName, QueueService } from './queue/queue.module';
import { createRedis } from './redis/redis.module';
import { TrainingService } from './training/training.service';

@Module({
  imports: CORE_MODULES,
  providers: [DatasetsService, ProjectsService, PlannerService, ProvidersService, TrainingService, DeploymentsService, MonitoringService],
})
class WorkerModule {}

type Handler = (data: Record<string, string>, job: Job) => Promise<unknown>;

/** Queue consumers. Scale horizontally by running more worker replicas. */
async function main(): Promise<void> {
  const cfg = loadConfig();
  const app = await NestFactory.createApplicationContext(WorkerModule, { bufferLogs: false });
  const log = new Logger('Worker');
  const datasets = app.get(DatasetsService);
  const projects = app.get(ProjectsService);
  const training = app.get(TrainingService);
  const deployments = app.get(DeploymentsService);
  const monitoring = app.get(MonitoringService);

  const handlers: Record<QueueName, { fn: Handler; concurrency: number; lockDuration?: number }> = {
    [QUEUES.ingest]: { fn: (d) => datasets.ingest(d.workspaceId, d.datasetId), concurrency: 2 },
    [QUEUES.profile]: { fn: (d) => datasets.runProfile(d.workspaceId, d.versionId, d.target), concurrency: 4 },
    // Planning waits for profiling: PROFILE_NOT_READY errors are retried with a fixed backoff.
    [QUEUES.plan]: { fn: (d, job) => projects.runPlanning(d.workspaceId, d.projectId, (job.data as JobEnvelope<unknown>).actorId), concurrency: 4 },
    [QUEUES.train]: { fn: (d) => training.process(d.workspaceId, d.runId), concurrency: 4, lockDuration: 120_000 },
    [QUEUES.batch]: { fn: (d) => deployments.processBatch(d.workspaceId, d.batchId), concurrency: 2, lockDuration: 120_000 },
    [QUEUES.monitor]: { fn: () => monitoring.snapshotAll(), concurrency: 1 },
  };

  const workers = Object.entries(handlers).map(([name, h]) => {
    const w = new Worker(
      name,
      async (job: Job) => {
        const env = job.data as JobEnvelope<Record<string, string>>;
        return runWithContext({ correlationId: env.correlationId ?? randomUUID(), userId: env.actorId }, async () => {
          log.log({ queue: name, jobId: job.id, attempt: job.attemptsMade + 1, correlationId: env.correlationId }, 'job_started');
          try {
            return await h.fn(env.data ?? {}, job);
          } catch (err) {
            log.error({ queue: name, jobId: job.id, err: (err as Error).message }, 'job_failed');
            if ((err as Error).name === 'ZodError') throw new UnrecoverableError((err as Error).message);
            throw err;
          }
        });
      },
      { connection: createRedis(cfg.REDIS_URL), concurrency: h.concurrency, lockDuration: h.lockDuration ?? 30_000 },
    );
    w.on('failed', (job, err) => log.warn({ queue: name, jobId: job?.id, attempts: job?.attemptsMade, err: err.message }, 'job_attempt_failed'));
    return w;
  });

  await app.get(QueueService).schedule(QUEUES.monitor, 5 * 60_000);
  log.log(`Worker sẵn sàng: ${Object.keys(handlers).join(', ')}`);

  const shutdown = async () => {
    log.log('Đang dừng worker…');
    await Promise.all(workers.map((w) => w.close()));
    await app.close();
    process.exit(0);
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

main().catch((err: Error) => {
  // eslint-disable-next-line no-console
  console.error(err.message);
  process.exit(1);
});
