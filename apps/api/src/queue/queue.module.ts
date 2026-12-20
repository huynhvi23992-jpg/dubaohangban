import { Global, Inject, Injectable, Module, OnModuleDestroy } from '@nestjs/common';
import { JobsOptions, Queue } from 'bullmq';
import { Redis } from 'ioredis';
import { correlationId } from '../common/context';
import { REDIS } from '../redis/redis.module';

export const QUEUES = {
  ingest: 'dataset-ingest',
  profile: 'dataset-profile',
  plan: 'model-planning',
  train: 'model-training',
  batch: 'batch-prediction',
  monitor: 'monitoring',
} as const;
export type QueueName = (typeof QUEUES)[keyof typeof QUEUES];

export interface JobEnvelope<T> {
  correlationId?: string;
  actorId?: string;
  data: T;
}

const DEFAULTS: JobsOptions = {
  attempts: 3,
  backoff: { type: 'exponential', delay: 5_000 },
  removeOnComplete: { age: 7 * 24 * 3600, count: 5000 },
  removeOnFail: { age: 30 * 24 * 3600 },
};

/** Producer side of the event-driven pipeline. Consumers live in worker.ts. */
@Injectable()
export class QueueService implements OnModuleDestroy {
  private readonly queues = new Map<QueueName, Queue>();

  constructor(@Inject(REDIS) private readonly redis: Redis) {}

  private queue(name: QueueName): Queue {
    let q = this.queues.get(name);
    if (!q) {
      q = new Queue(name, { connection: this.redis, defaultJobOptions: DEFAULTS });
      this.queues.set(name, q);
    }
    return q;
  }

  async enqueue<T>(name: QueueName, data: T, opts: JobsOptions & { actorId?: string } = {}): Promise<string> {
    const { actorId, ...jobOpts } = opts;
    const envelope: JobEnvelope<T> = { correlationId: correlationId(), actorId, data };
    const job = await this.queue(name).add(name, envelope, jobOpts);
    return job.id as string;
  }

  async schedule(name: QueueName, everyMs: number): Promise<void> {
    await this.queue(name).upsertJobScheduler(`${name}-scheduler`, { every: everyMs }, { name, data: { data: {} } });
  }

  async counts() {
    const out: Record<string, Record<string, number>> = {};
    for (const name of Object.values(QUEUES)) out[name] = await this.queue(name).getJobCounts('waiting', 'active', 'failed', 'delayed');
    return out;
  }

  async onModuleDestroy(): Promise<void> {
    await Promise.all([...this.queues.values()].map((q) => q.close()));
  }
}

@Global()
@Module({ providers: [QueueService], exports: [QueueService] })
export class QueueModule {}
