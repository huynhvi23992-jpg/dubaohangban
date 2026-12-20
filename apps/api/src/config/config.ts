import { Global, Module } from '@nestjs/common';
import { z } from 'zod';

const bool = z
  .union([z.boolean(), z.string()])
  .transform((v) => v === true || v === 'true' || v === '1');

const EnvSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    API_PORT: z.coerce.number().int().default(4000),
    WEB_URL: z.string().url().default('http://localhost:3000'),
    CORS_ORIGINS: z
      .string()
      .default('http://localhost:3000')
      .transform((s) => s.split(',').map((o) => o.trim()).filter(Boolean)),
    DATABASE_URL: z.string().min(1),
    REDIS_URL: z.string().default('redis://localhost:6379'),
    JWT_ACCESS_SECRET: z.string().min(32, 'JWT_ACCESS_SECRET phải dài ít nhất 32 ký tự'),
    JWT_ACCESS_TTL: z.string().default('15m'),
    JWT_REFRESH_TTL_DAYS: z.coerce.number().int().min(1).max(90).default(14),
    MASTER_KEYS: z.string().min(1, 'MASTER_KEYS bắt buộc (xem .env.example)'),
    MASTER_KEY_ACTIVE_ID: z.string().min(1).default('k1'),
    ALLOW_PRIVATE_PROVIDER_URLS: bool.default(false),
    S3_ENDPOINT: z.string().url().optional().or(z.literal('').transform(() => undefined)),
    // Optional public URL of the same bucket host, used only to sign browser download links.
    S3_PUBLIC_ENDPOINT: z.string().url().optional().or(z.literal('').transform(() => undefined)),
    S3_REGION: z.string().default('us-east-1'),
    S3_BUCKET: z.string().default('modelforge'),
    S3_ACCESS_KEY_ID: z.string().optional(),
    S3_SECRET_ACCESS_KEY: z.string().optional(),
    S3_FORCE_PATH_STYLE: bool.default(true),
    ML_SERVICE_URL: z.string().url().default('http://localhost:8000'),
    ML_SERVICE_TOKEN: z.string().default(''),
    SMTP_URL: z.string().optional(),
    MAIL_FROM: z.string().default('ModelForge <no-reply@example.com>'),
    MAX_UPLOAD_MB: z.coerce.number().int().min(1).max(5000).default(200),
    LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),
  })
  .superRefine((env, ctx) => {
    if (env.NODE_ENV === 'production') {
      if (env.ML_SERVICE_TOKEN.length < 32) ctx.addIssue({ code: 'custom', path: ['ML_SERVICE_TOKEN'], message: 'bắt buộc ≥ 32 ký tự ở production' });
      if (!env.SMTP_URL) ctx.addIssue({ code: 'custom', path: ['SMTP_URL'], message: 'bắt buộc ở production (email đặt lại mật khẩu)' });
      if (env.ALLOW_PRIVATE_PROVIDER_URLS) ctx.addIssue({ code: 'custom', path: ['ALLOW_PRIVATE_PROVIDER_URLS'], message: 'không được bật ở production' });
    }
  });

export type AppConfig = z.infer<typeof EnvSchema>;
export const APP_CONFIG = Symbol('APP_CONFIG');

let cached: AppConfig | undefined;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  if (cached && env === process.env) return cached;
  const parsed = EnvSchema.safeParse(env);
  if (!parsed.success) {
    // Print only variable names + messages; never values.
    const issues = parsed.error.issues.map((i) => `  - ${i.path.join('.')}: ${i.message}`).join('\n');
    throw new Error(`Cấu hình môi trường không hợp lệ:\n${issues}`);
  }
  if (env === process.env) cached = parsed.data;
  return parsed.data;
}

export function resetConfigCache(): void {
  cached = undefined;
}

@Global()
@Module({
  providers: [{ provide: APP_CONFIG, useFactory: () => loadConfig() }],
  exports: [APP_CONFIG],
})
export class ConfigModule {}
