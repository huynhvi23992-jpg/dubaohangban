import { randomBytes } from 'node:crypto';

// Test-only configuration. Real deployments read these from the environment / secret manager.
process.env.NODE_ENV = 'test';
process.env.DATABASE_URL ??= 'postgresql://postgres@127.0.0.1:55432/modelforge_test?schema=public';
process.env.REDIS_URL ??= 'redis://127.0.0.1:56379';
process.env.JWT_ACCESS_SECRET ??= randomBytes(48).toString('base64');
process.env.MASTER_KEYS ??= `k1:${randomBytes(32).toString('base64')},k2:${randomBytes(32).toString('base64')}`;
process.env.MASTER_KEY_ACTIVE_ID ??= 'k1';
process.env.ML_SERVICE_URL ??= 'http://127.0.0.1:59999';
process.env.ML_SERVICE_TOKEN ??= randomBytes(32).toString('hex');
process.env.S3_BUCKET ??= 'modelforge-test';
process.env.LOG_LEVEL ??= 'error';
