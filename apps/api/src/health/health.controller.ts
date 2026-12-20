import { Controller, Get, Inject, Module, ServiceUnavailableException } from '@nestjs/common';
import { Redis } from 'ioredis';
import { Public } from '../common/decorators';
import { APP_CONFIG, AppConfig } from '../config/config';
import { PrismaService } from '../prisma/prisma.service';
import { REDIS } from '../redis/redis.module';
import { StorageService } from '../storage/storage.service';

@Controller()
export class HealthController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    @Inject(REDIS) private readonly redis: Redis,
    @Inject(APP_CONFIG) private readonly cfg: AppConfig,
  ) {}

  /** Liveness: the process is up. */
  @Public()
  @Get('health')
  health() {
    return { status: 'ok' };
  }

  /** Readiness: dependencies reachable. Used by Kubernetes before routing traffic. */
  @Public()
  @Get('ready')
  async ready() {
    const checks = await Promise.all([
      this.prisma.$queryRaw`SELECT 1`.then(() => true).catch(() => false),
      this.redis.ping().then((r) => r === 'PONG').catch(() => false),
      this.storage.ping(),
      fetch(`${this.cfg.ML_SERVICE_URL}/health`, { signal: AbortSignal.timeout(2000) }).then((r) => r.ok).catch(() => false),
    ]);
    const result = { database: checks[0], redis: checks[1], storage: checks[2], mlService: checks[3] };
    if (!checks[0] || !checks[1]) throw new ServiceUnavailableException({ message: 'not ready', details: result });
    return { status: checks.every(Boolean) ? 'ready' : 'degraded', checks: result };
  }
}

@Module({ controllers: [HealthController] })
export class HealthModule {}
