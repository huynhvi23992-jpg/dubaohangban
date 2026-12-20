import { MiddlewareConsumer, Module, NestModule, RequestMethod } from '@nestjs/common';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import { LoggerModule } from 'nestjs-pino';
import { AuditModule } from './audit/audit.service';
import { AuthModule } from './auth/auth.controller';
import { correlationMiddleware } from './common/context';
import { AllExceptionsFilter } from './common/exceptions.filter';
import { ConfigModule, loadConfig } from './config/config';
import { CryptoModule } from './crypto/secrets.service';
import { DatasetsModule } from './datasets/datasets.controller';
import { ForecastsModule } from './forecasts/forecasts.module';
import { DeploymentsModule } from './deployments/deployments.controller';
import { HealthModule } from './health/health.controller';
import { MlModule } from './ml/ml-client.service';
import { MonitoringModule } from './monitoring/monitoring.service';
import { PrismaModule } from './prisma/prisma.service';
import { ProjectsModule } from './projects/projects.service';
import { ProvidersModule } from './providers/providers.service';
import { QueueModule } from './queue/queue.module';
import { RedisModule } from './redis/redis.module';
import { RegistryModule } from './registry/registry.service';
import { StorageModule } from './storage/storage.service';
import { TrainingModule } from './training/training.controller';
import { WorkspacesModule } from './workspaces/workspaces.service';

/** Infrastructure shared by the HTTP API and the queue worker. */
export const CORE_MODULES = [ConfigModule, PrismaModule, RedisModule, StorageModule, MlModule, QueueModule, AuditModule, CryptoModule];

const cfg = loadConfig();

@Module({
  imports: [
    LoggerModule.forRoot({
      pinoHttp: {
        level: cfg.LOG_LEVEL,
        genReqId: (req) => (req as unknown as { id?: string }).id ?? '',
        customProps: (req) => ({ correlationId: (req as unknown as { id?: string }).id }),
        // Structured logs never contain credentials, cookies or API keys.
        redact: {
          paths: ['req.headers.authorization', 'req.headers.cookie', 'req.headers["x-api-key"]', 'res.headers["set-cookie"]', '*.password', '*.apiKey', '*.token', '*.refreshToken', '*.connectionString'],
          censor: '[REDACTED]',
        },
        autoLogging: { ignore: (req) => ['/health', '/ready', '/metrics'].includes(req.url ?? '') },
        transport: cfg.NODE_ENV === 'development' ? { target: 'pino/file', options: { destination: 1 } } : undefined,
      },
    }),
    ThrottlerModule.forRoot([{ name: 'default', ttl: 60_000, limit: 300 }]),
    ...CORE_MODULES,
    AuthModule,
    WorkspacesModule,
    ProvidersModule,
    DatasetsModule,
    ProjectsModule,
    TrainingModule,
    RegistryModule,
    DeploymentsModule,
    MonitoringModule,
    ForecastsModule,
    HealthModule,
  ],
  providers: [
    { provide: APP_GUARD, useClass: ThrottlerGuard },
    { provide: APP_FILTER, useClass: AllExceptionsFilter },
  ],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(correlationMiddleware).forRoutes({ path: '*', method: RequestMethod.ALL });
  }
}
