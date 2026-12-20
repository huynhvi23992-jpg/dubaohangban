import './tracing';
import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import cookieParser from 'cookie-parser';
import helmet from 'helmet';
import { Logger } from 'nestjs-pino';
import { AppModule } from './app.module';
import { loadConfig } from './config/config';

/** Shared HTTP hardening so tests run against exactly the production configuration. */
export function configureApp(app: NestExpressApplication): NestExpressApplication {
  const cfg = loadConfig();
  app.set('trust proxy', 1);
  app.disable('x-powered-by');
  app.use(helmet({ contentSecurityPolicy: { directives: { defaultSrc: ["'none'"], frameAncestors: ["'none'"] } }, crossOriginResourcePolicy: { policy: 'same-site' } }));
  app.use(cookieParser());
  app.useBodyParser('json', { limit: '5mb' });
  app.enableCors({ origin: cfg.CORS_ORIGINS, credentials: true, allowedHeaders: ['content-type', 'authorization', 'x-correlation-id', 'x-api-key'], exposedHeaders: ['x-correlation-id'] });
  app.setGlobalPrefix('api/v1', { exclude: ['health', 'ready', 'metrics'] });
  app.enableShutdownHooks();
  return app;
}

export async function createApp(): Promise<NestExpressApplication> {
  const app = await NestFactory.create<NestExpressApplication>(AppModule, { bufferLogs: true });
  app.useLogger(app.get(Logger));
  return configureApp(app);
}

async function bootstrap(): Promise<void> {
  const app = await createApp();
  await app.listen(loadConfig().API_PORT, '0.0.0.0');
}

if (require.main === module) {
  bootstrap().catch((err: Error) => {
    // eslint-disable-next-line no-console
    console.error(err.message);
    process.exit(1);
  });
}
