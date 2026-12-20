import { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { PrismaClient } from '@prisma/client';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AppModule } from '../src/app.module';
import { DatasetsService } from '../src/datasets/datasets.service';
import { configureApp } from '../src/main';
import { MlClient, MlServiceError } from '../src/ml/ml-client.service';
import { ProjectsService } from '../src/projects/projects.service';
import { StorageService } from '../src/storage/storage.service';
import { TrainingService } from '../src/training/training.service';

/**
 * End-to-end tests over real PostgreSQL + Redis with the HTTP stack exactly as in production.
 * Only the Python ML service and S3 are replaced by in-memory fakes.
 */

const PROFILE = {
  rowCount: 600,
  columnCount: 5,
  qualityScore: 92,
  columns: [
    { name: 'customer_id', semanticType: 'identifier', unique: 600, missingPct: 0 },
    { name: 'tenure', semanticType: 'numeric', unique: 70, missingPct: 0, skew: 0.1 },
    { name: 'monthly_charges', semanticType: 'numeric', unique: 500, missingPct: 0.05, skew: 0.3 },
    { name: 'contract', semanticType: 'categorical', unique: 3, missingPct: 0 },
    { name: 'churned', semanticType: 'categorical', unique: 2, missingPct: 0 },
  ],
  warnings: [],
  target: { kind: 'categorical', distribution: { No: 0.7, Yes: 0.3 } },
};

const TRAIN_RESULT = {
  candidates: [
    { algorithm: 'logistic_regression', status: 'ok', params: { C: 1 }, metrics: { f1: 0.71, accuracy: 0.8 }, trainingTimeSec: 0.4, featureImportance: [{ feature: 'tenure', importance: 0.6 }] },
    { algorithm: 'lightgbm', status: 'ok', params: {}, metrics: { f1: 0.76, accuracy: 0.83 }, trainingTimeSec: 1.2, featureImportance: [] },
  ],
  best: { algorithm: 'lightgbm', params: {}, validationMetrics: { f1: 0.76 }, testMetrics: { f1: 0.75, roc_auc: 0.84 }, featureImportance: [] },
  signature: { problemType: 'classification', inputs: [{ name: 'tenure', type: 'numeric' }], classes: ['No', 'Yes'] },
  dataSplit: { train: 420, validation: 60, test: 120 },
  artifact: { uri: 's3://modelforge-test/workspaces/x/model.joblib', sha256: 'a'.repeat(64), sizeBytes: 1000 },
  generated: { 'train.py': { uri: 's3://modelforge-test/workspaces/x/generated/train.py', sha256: 'b'.repeat(64), sizeBytes: 10 } },
};

const mlJobs = new Map<string, number>();
const mlMock = {
  profile: vi.fn(async () => PROFILE),
  submitTraining: vi.fn(async (p: { runId: string }) => {
    mlJobs.set(p.runId, 0);
    return { jobId: p.runId };
  }),
  job: vi.fn(async (id: string) => {
    if (!mlJobs.has(id)) throw new MlServiceError('not found', 404);
    return { jobId: id, status: 'SUCCEEDED', progress: 1, message: 'done', result: TRAIN_RESULT };
  }),
  cancel: vi.fn(async () => ({ cancelled: true })),
  predict: vi.fn(async (_u: string, _s: string, records: unknown[]) => ({ predictions: records.map(() => ({ label: 'Yes', probabilities: { No: 0.2, Yes: 0.8 } })) })),
  drift: vi.fn(),
  codegen: vi.fn(async () => ({ 'train.py': 'print(1)' })),
  extractSql: vi.fn(),
  submitBatch: vi.fn(),
  salesForecast: vi.fn(async () => ({
    dataStart: '2026-10-20',
    dataEnd: '2026-12-20',
    forecastDates: ['2026-12-21', '2026-12-22'],
    method: 'weighted_4w',
    methodLabel: 'Trung bình có trọng số 4 tuần gần nhất',
    seriesCount: 1,
    totals: { forecastTotal: 12.5, last7Total: 11, low: 9, high: 16 },
    backtest: { scores: { weighted_4w: { weeklyWape: 0.38, totalError: 0.2 } }, stockCoverage: 0.86 },
    series: [{ key: '169', name: 'QUẦN JEAN', forecast: [6, 6.5], forecastTotal: 12.5 }],
  })),
};

const storageMock = {
  bucket: 'modelforge-test',
  uri: (k: string) => `s3://modelforge-test/${k}`,
  keyFromUri: (u: string) => u.replace('s3://modelforge-test/', ''),
  putFile: vi.fn(async () => ({ sha256: 'c'.repeat(64), sizeBytes: 123 })),
  putBuffer: vi.fn(async () => ({ sha256: 'c'.repeat(64), sizeBytes: 123 })),
  getText: vi.fn(async () => 'print("hello")'),
  presignedGet: vi.fn(async () => 'https://storage.example/presigned'),
  copy: vi.fn(),
  ping: vi.fn(async () => true),
};

let app: NestExpressApplication;
let prisma: PrismaClient;
const PASSWORD = 'Sup3rSecretPass!';

async function register(email: string, name = 'User') {
  const res = await request(app.getHttpServer()).post('/api/v1/auth/register').send({ email, password: PASSWORD, name });
  expect(res.status).toBe(201);
  return { token: res.body.accessToken as string, cookie: res.headers['set-cookie'] as unknown as string[], userId: res.body.user.id as string };
}

const api = () => request(app.getHttpServer());

beforeAll(async () => {
  prisma = new PrismaClient();
  const tables = await prisma.$queryRaw<{ tablename: string }[]>`SELECT tablename FROM pg_tables WHERE schemaname='public' AND tablename <> '_prisma_migrations'`;
  await prisma.$executeRawUnsafe(`TRUNCATE ${tables.map((t) => `"${t.tablename}"`).join(',')} CASCADE`);
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(MlClient)
    .useValue(mlMock)
    .overrideProvider(StorageService)
    .useValue(storageMock)
    .compile();
  app = configureApp(moduleRef.createNestApplication<NestExpressApplication>({ logger: false }));
  await app.init();
});

afterAll(async () => {
  await app?.close();
  await prisma?.$disconnect();
});

describe('ModelForge API (e2e)', () => {
  let owner: Awaited<ReturnType<typeof register>>;
  let admin: Awaited<ReturnType<typeof register>>;
  let viewer: Awaited<ReturnType<typeof register>>;
  let outsider: Awaited<ReturnType<typeof register>>;
  let ws: string;
  let providerId: string;
  let versionId: string;
  let projectId: string;
  let planId: string;
  let modelVersionId: string;

  it('exposes health and echoes correlation ids', async () => {
    const res = await api().get('/health').set('x-correlation-id', 'test-correlation-123');
    expect(res.status).toBe(200);
    expect(res.headers['x-correlation-id']).toBe('test-correlation-123');
    expect(res.headers['x-powered-by']).toBeUndefined();
  });

  it('registers users with an httpOnly refresh cookie and a personal workspace', async () => {
    owner = await register('owner@example.com', 'Owner');
    admin = await register('admin@example.com', 'Admin');
    viewer = await register('viewer@example.com', 'Viewer');
    outsider = await register('outsider@example.com', 'Outsider');
    expect(owner.cookie.join(';')).toMatch(/mf_rt=.+HttpOnly/i);
    expect(owner.cookie.join(';')).toMatch(/SameSite=Strict/i);
    const me = await api().get('/api/v1/auth/me').set('authorization', `Bearer ${owner.token}`);
    expect(me.body.memberships[0].role).toBe('OWNER');
    expect(me.body.passwordHash).toBeUndefined();
    ws = me.body.memberships[0].workspace.id;
  });

  it('validates input with consistent error bodies', async () => {
    const res = await api().post('/api/v1/auth/register').send({ email: 'bad', password: 'short', name: '' });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('validation_error');
    expect(res.body.correlationId).toBeTruthy();
    expect(res.body.details.map((d: { path: string }) => d.path)).toEqual(expect.arrayContaining(['email', 'password']));
  });

  it('rejects requests without a token and duplicate emails', async () => {
    expect((await api().get('/api/v1/workspaces')).status).toBe(401);
    expect((await api().post('/api/v1/auth/register').send({ email: 'owner@example.com', password: PASSWORD, name: 'x' })).status).toBe(409);
  });

  it('rotates refresh tokens and revokes the family on reuse', async () => {
    const first = await api().post('/api/v1/auth/refresh').set('Cookie', owner.cookie);
    expect(first.status).toBe(200);
    expect(first.body.accessToken).toBeTruthy();
    // Replaying the original (now rotated) token is detected as theft.
    const replay = await api().post('/api/v1/auth/refresh').set('Cookie', owner.cookie);
    expect(replay.status).toBe(401);
    const afterTheft = await api().post('/api/v1/auth/refresh').set('Cookie', first.headers['set-cookie'] as unknown as string[]);
    expect(afterTheft.status).toBe(401);
  });

  it('locks the account after repeated failed logins', async () => {
    for (let i = 0; i < 5; i++) await api().post('/api/v1/auth/login').send({ email: 'outsider@example.com', password: 'WrongPassword1' });
    const res = await api().post('/api/v1/auth/login').send({ email: 'outsider@example.com', password: PASSWORD });
    expect(res.status).toBe(401);
    expect(res.body.message).toMatch(/tạm khoá/);
  });

  it('manages members with role-rank rules', async () => {
    const auth = { authorization: `Bearer ${owner.token}` };
    expect((await api().post(`/api/v1/workspaces/${ws}/members`).set(auth).send({ email: 'admin@example.com', role: 'ADMIN' })).status).toBe(201);
    expect((await api().post(`/api/v1/workspaces/${ws}/members`).set(auth).send({ email: 'viewer@example.com', role: 'VIEWER' })).status).toBe(201);
    // Admin cannot create a new owner.
    const res = await api().post(`/api/v1/workspaces/${ws}/members`).set({ authorization: `Bearer ${admin.token}` }).send({ email: 'outsider@example.com', role: 'OWNER' });
    expect(res.status).toBe(403);
  });

  it('isolates tenants: non-members get 404, viewers get 403 on writes', async () => {
    expect((await api().get(`/api/v1/workspaces/${ws}/datasets`).set({ authorization: `Bearer ${outsider.token}` })).status).toBe(404);
    const res = await api()
      .post(`/api/v1/workspaces/${ws}/providers`)
      .set({ authorization: `Bearer ${viewer.token}` })
      .send({ name: 'x', kind: 'OPENAI', apiKey: 'sk-test-1234567890', defaultModel: 'gpt-4o-mini' });
    expect(res.status).toBe(403);
    expect((await api().get(`/api/v1/workspaces/${ws}/audit-logs`).set({ authorization: `Bearer ${viewer.token}` })).status).toBe(403);
  });

  it('stores provider keys encrypted and only returns a masked preview', async () => {
    const secret = 'sk-proj-THISISAVERYSECRETKEY9876';
    const res = await api()
      .post(`/api/v1/workspaces/${ws}/providers`)
      .set({ authorization: `Bearer ${owner.token}` })
      .send({ name: 'OpenAI prod', kind: 'OPENAI', apiKey: secret, defaultModel: 'gpt-4o-mini', monthlyRequestLimit: 100 });
    expect(res.status).toBe(201);
    providerId = res.body.id;
    expect(JSON.stringify(res.body)).not.toContain('THISISAVERYSECRETKEY');
    expect(res.body.keyPreview).toBe('…9876');
    const rows = await prisma.secret.findMany({ where: { ref: `provider:${providerId}` } });
    expect(rows).toHaveLength(1);
    expect(rows[0].ciphertext.toString('utf8')).not.toContain('SECRETKEY');
    const list = await api().get(`/api/v1/workspaces/${ws}/providers`).set({ authorization: `Bearer ${viewer.token}` });
    expect(JSON.stringify(list.body)).not.toContain('SECRETKEY');
  });

  it('rotates provider keys with versioning and health checks', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ choices: [{ message: { content: 'pong' } }], model: 'gpt-4o-mini' }), { status: 200 }));
    const res = await api().post(`/api/v1/workspaces/${ws}/providers/${providerId}/rotate-key`).set({ authorization: `Bearer ${owner.token}` }).send({ apiKey: 'sk-proj-ROTATEDKEYVALUE0000' });
    fetchSpy.mockRestore();
    expect(res.status).toBe(201);
    expect(res.body.keyVersion).toBe(2);
    expect(res.body.status).toBe('HEALTHY');
    const versions = await prisma.secret.findMany({ where: { ref: `provider:${providerId}` }, orderBy: { version: 'asc' } });
    expect(versions.map((v) => v.active)).toEqual([false, true]);
  });

  it('blocks SSRF via custom provider endpoints', async () => {
    const res = await api()
      .post(`/api/v1/workspaces/${ws}/providers`)
      .set({ authorization: `Bearer ${owner.token}` })
      .send({ name: 'evil', kind: 'OPENAI_COMPATIBLE', apiKey: 'sk-test-1234567890', baseUrl: 'http://169.254.169.254/latest', defaultModel: 'x' });
    expect(res.status).toBe(400);
  });

  it('uploads datasets with content sniffing and profiles them', async () => {
    const bad = await api().post(`/api/v1/workspaces/${ws}/datasets/upload`).set({ authorization: `Bearer ${owner.token}` }).field('name', 'bin').attach('file', Buffer.from([0, 1, 2, 3, 0, 0]), 'fake.csv');
    expect(bad.status).toBe(400);
    const csv = 'customer_id,tenure,monthly_charges,contract,churned\nC1,1,70,month,Yes\nC2,40,50,two_year,No\n';
    const res = await api().post(`/api/v1/workspaces/${ws}/datasets/upload`).set({ authorization: `Bearer ${owner.token}` }).field('name', 'Churn').attach('file', Buffer.from(csv), 'churn.csv');
    expect(res.status).toBe(201);
    versionId = res.body.versionId;
    await app.get(DatasetsService).runProfile(ws, versionId);
    const prof = await api().get(`/api/v1/workspaces/${ws}/datasets/versions/${versionId}/profile`).set({ authorization: `Bearer ${viewer.token}` });
    expect(prof.body.status).toBe('SUCCEEDED');
    expect(prof.body.profile.qualityScore).toBe(92);
  });

  it('creates multi-product sales forecasts with RBAC, audit and readable ML errors', async () => {
    const path = `/api/v1/workspaces/${ws}/forecasts`;
    const body = { datasetVersionId: versionId, name: 'Tuần tới' };
    expect((await api().post(path).set({ authorization: `Bearer ${viewer.token}` }).send(body)).status).toBe(403);
    expect((await api().post(path).set({ authorization: `Bearer ${owner.token}` }).send({ ...body, horizon: 90 })).status).toBe(400);

    const res = await api().post(path).set({ authorization: `Bearer ${owner.token}` }).send(body);
    expect(res.status).toBe(201);
    expect(res.body.status).toBe('SUCCEEDED');
    expect(res.body.summary).toMatchObject({ forecastTotal: 12.5, seriesCount: 1, weeklyWape: 0.38, forecastFrom: '2026-12-21', forecastLow: 9, forecastHigh: 16, stockCoverage: 0.86 });
    expect(mlMock.salesForecast).toHaveBeenCalledWith(expect.stringContaining('s3://modelforge-test/'), 'csv', { level: 'model', horizon: 7, excludeZeroPrice: true, subtractReturns: false, maxUnitsPerOrder: 50 });

    const list = await api().get(path).set({ authorization: `Bearer ${viewer.token}` });
    expect(list.status).toBe(200);
    expect(list.body[0]).not.toHaveProperty('result');
    expect(list.body[0].datasetVersion.dataset.name).toBe('Churn');
    const one = await api().get(`${path}/${res.body.id}`).set({ authorization: `Bearer ${viewer.token}` });
    expect(one.body.result.series[0].key).toBe('169');

    mlMock.salesForecast.mockRejectedValueOnce(new MlServiceError('bad', 400, { error: 'bad_request', detail: 'Cần ít nhất 21 ngày dữ liệu (hiện có 2 ngày)' }));
    const bad = await api().post(path).set({ authorization: `Bearer ${owner.token}` }).send(body);
    expect(bad.status).toBe(400);
    expect(bad.body.message).toContain('Cần ít nhất 21 ngày');
    const failed = await prisma.salesForecast.findFirst({ where: { workspaceId: ws, status: 'FAILED' } });
    expect(failed?.error).toContain('21 ngày');

    expect((await api().delete(`${path}/${res.body.id}`).set({ authorization: `Bearer ${viewer.token}` })).status).toBe(403);
    expect((await api().delete(`${path}/${res.body.id}`).set({ authorization: `Bearer ${owner.token}` })).status).toBe(204);
    expect((await api().get(`${path}/${res.body.id}`).set({ authorization: `Bearer ${owner.token}` })).status).toBe(404);
    expect(await prisma.auditLog.count({ where: { workspaceId: ws, action: { in: ['forecast.created', 'forecast.deleted'] } } })).toBe(3);
  });

  it('turns a natural-language prompt into a validated AI plan (with injection-safe reconciliation)', async () => {
    const res = await api()
      .post(`/api/v1/workspaces/${ws}/projects`)
      .set({ authorization: `Bearer ${owner.token}` })
      .send({ name: 'Churn model', prompt: 'Xây dựng mô hình dự đoán khách hàng rời bỏ (churned) từ tệp CSV. Key của tôi: sk-proj-LEAKEDKEY1234567890XX', datasetVersionId: versionId, providerConnectionId: providerId });
    expect(res.status).toBe(201);
    projectId = res.body.id;

    const aiSpec = {
      problemType: 'classification',
      objective: 'churn',
      target: 'churned',
      features: ['tenure', 'monthly_charges', 'contract', 'hallucinated_col'],
      candidates: [{ algorithm: 'logistic_regression' }, { algorithm: 'lightgbm' }],
      metrics: { primary: 'f1', additional: ['roc_auc'] },
      rationale: 'ok',
    };
    // First response is invalid (hallucinated column passes schema but is reconciled away).
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ choices: [{ message: { content: '```json\n' + JSON.stringify(aiSpec) + '\n```' } }], model: 'gpt-4o-mini', usage: { prompt_tokens: 900, completion_tokens: 300 } }), { status: 200 }),
    );
    await app.get(ProjectsService).runPlanning(ws, projectId, owner.userId);
    const sentBody = JSON.parse((fetchSpy.mock.calls[0][1] as RequestInit).body as string);
    fetchSpy.mockRestore();
    // Raw rows are not shared with the provider unless the user opts in.
    expect(JSON.stringify(sentBody)).not.toContain('C1');

    const project = await api().get(`/api/v1/workspaces/${ws}/projects/${projectId}`).set({ authorization: `Bearer ${owner.token}` });
    expect(project.body.status).toBe('PLANNED');
    const plan = project.body.plans[0];
    planId = plan.id;
    expect(plan.source).toBe('ai:gpt-4o-mini');
    expect(plan.spec.features).not.toContain('hallucinated_col');
    expect(plan.warnings.length).toBeGreaterThan(0);

    const audit = await prisma.auditLog.findFirst({ where: { action: 'prompt.submitted', resourceId: projectId } });
    expect(JSON.stringify(audit?.metadata)).not.toContain('LEAKEDKEY');
    const call = await prisma.auditLog.findFirst({ where: { action: 'provider.call' } });
    expect(call?.metadata).toMatchObject({ purpose: 'model_planning', promptTokens: 900 });
    const usage = await prisma.providerUsage.findFirst({ where: { connectionId: providerId } });
    expect(usage?.requests).toBe(1); // health checks do not count against the quota
  });

  it('falls back to the heuristic planner when the provider fails', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{"error":"bad key"}', { status: 401 }));
    await app.get(ProjectsService).runPlanning(ws, projectId, owner.userId);
    fetchSpy.mockRestore();
    const project = await prisma.modelProject.findUniqueOrThrow({ where: { id: projectId }, include: { plans: { orderBy: { version: 'desc' }, take: 1 } } });
    expect(project.plans[0].source).toBe('heuristic');
    expect(project.plans[0].version).toBe(2);
  });

  it('trains, compares candidates and registers a versioned model', async () => {
    expect((await api().post(`/api/v1/workspaces/${ws}/projects/${projectId}/runs`).set({ authorization: `Bearer ${viewer.token}` }).send({ planId })).status).toBe(403);
    const run = await api().post(`/api/v1/workspaces/${ws}/projects/${projectId}/runs`).set({ authorization: `Bearer ${owner.token}` }).send({ planId });
    expect(run.status).toBe(201);
    await app.get(TrainingService).process(ws, run.body.id);
    const cmp = await api().get(`/api/v1/workspaces/${ws}/projects/${projectId}/comparison`).set({ authorization: `Bearer ${viewer.token}` });
    expect(cmp.body.candidates).toHaveLength(2);
    expect(cmp.body.candidates.find((c: { isBest: boolean }) => c.isBest).algorithm).toBe('lightgbm');
    const models = await api().get(`/api/v1/workspaces/${ws}/models`).set({ authorization: `Bearer ${owner.token}` });
    modelVersionId = models.body[0].versions[0].id;
    expect(models.body[0].versions[0].version).toBe(1);
    const artifacts = await api().get(`/api/v1/workspaces/${ws}/runs/${run.body.id}/artifacts`).set({ authorization: `Bearer ${owner.token}` });
    expect(artifacts.body.map((a: { kind: string }) => a.kind)).toEqual(expect.arrayContaining(['TRAINING_CODE', 'MODEL_BINARY']));
  });

  let deploymentId: string;
  let slug: string;
  let apiKey: string;

  it('requires four-eyes approval before production', async () => {
    const res = await api()
      .post(`/api/v1/workspaces/${ws}/deployments`)
      .set({ authorization: `Bearer ${owner.token}` })
      .send({ modelVersionId, name: 'Churn API', environment: 'PRODUCTION', rateLimitPerMinute: 3 });
    expect(res.status).toBe(201);
    deploymentId = res.body.id;
    slug = res.body.slug;
    const rev = res.body.revisions[0];
    expect(rev.status).toBe('PENDING_APPROVAL');
    const self = await api().post(`/api/v1/workspaces/${ws}/deployments/${deploymentId}/revisions/${rev.id}/review`).set({ authorization: `Bearer ${owner.token}` }).send({ approve: true });
    expect(self.status).toBe(403);
    const ok = await api().post(`/api/v1/workspaces/${ws}/deployments/${deploymentId}/revisions/${rev.id}/review`).set({ authorization: `Bearer ${admin.token}` }).send({ approve: true, comment: 'LGTM' });
    expect(ok.status).toBe(200);
    expect(ok.body.status).toBe('ACTIVE');
    const mv = await prisma.modelVersion.findUniqueOrThrow({ where: { id: modelVersionId } });
    expect(mv.stage).toBe('PRODUCTION');
  });

  it('serves predictions with API-key auth, input validation and rate limiting', async () => {
    const key = await api().post(`/api/v1/workspaces/${ws}/deployments/${deploymentId}/keys`).set({ authorization: `Bearer ${owner.token}` }).send({ name: 'app' });
    apiKey = key.body.apiKey;
    expect(apiKey).toMatch(/^mf_live_/);
    const stored = await prisma.endpointApiKey.findFirstOrThrow({ where: { id: key.body.id } });
    expect(JSON.stringify(stored)).not.toContain(apiKey.slice(16));

    expect((await api().post(`/api/v1/predict/${slug}`).send({ records: [{ tenure: 1 }] })).status).toBe(401);
    expect((await api().post(`/api/v1/predict/${slug}`).set('x-api-key', `${apiKey.slice(0, -2)}xx`).send({ records: [{ tenure: 1 }] })).status).toBe(401);
    const empty = await api().post(`/api/v1/predict/${slug}`).set('x-api-key', apiKey).send({ records: [] });
    expect(empty.status, JSON.stringify(empty.body)).toBe(400);

    const ok = await api().post(`/api/v1/predict/${slug}`).set('x-api-key', apiKey).send({ records: [{ tenure: 1, contract: 'month' }] });
    expect(ok.status).toBe(200);
    expect(ok.body.predictions[0].label).toBe('Yes');
    expect(ok.body.model.version).toBe(1);
    await api().post(`/api/v1/predict/${slug}`).set('authorization', `Bearer ${apiKey}`).send({ records: [{ tenure: 2 }] });
    await api().post(`/api/v1/predict/${slug}`).set('x-api-key', apiKey).send({ records: [{ tenure: 3 }] });
    const limited = await api().post(`/api/v1/predict/${slug}`).set('x-api-key', apiKey).send({ records: [{ tenure: 4 }] });
    expect(limited.status).toBe(429);
    await new Promise((r) => setTimeout(r, 200));
    const logs = await prisma.predictionLog.findMany({ where: { deploymentId } });
    expect(logs.length).toBeGreaterThanOrEqual(4);
    expect(logs.every((l) => l.input === null)).toBe(true); // payload logging is opt-in
  });

  it('rolls back to the previous revision', async () => {
    const res = await api().post(`/api/v1/workspaces/${ws}/deployments/${deploymentId}/revisions`).set({ authorization: `Bearer ${owner.token}` }).send({ modelVersionId });
    const pending = res.body.revisions.find((r: { status: string }) => r.status === 'PENDING_APPROVAL');
    await api().post(`/api/v1/workspaces/${ws}/deployments/${deploymentId}/revisions/${pending.id}/review`).set({ authorization: `Bearer ${admin.token}` }).send({ approve: true });
    const rb = await api().post(`/api/v1/workspaces/${ws}/deployments/${deploymentId}/rollback`).set({ authorization: `Bearer ${admin.token}` }).send({});
    expect(rb.status).toBe(200);
    const statuses = rb.body.revisions.map((r: { revision: number; status: string }) => `${r.revision}:${r.status}`);
    expect(statuses).toEqual(['2:ROLLED_BACK', '1:ACTIVE']);
  });

  it('records a complete, secret-free audit trail', async () => {
    const res = await api().get(`/api/v1/workspaces/${ws}/audit-logs?limit=200`).set({ authorization: `Bearer ${owner.token}` });
    expect(res.status).toBe(200);
    const actions = new Set(res.body.items.map((i: { action: string }) => i.action));
    for (const a of ['secret.created', 'secret.rotated', 'secret.used', 'provider.connected', 'provider.call', 'dataset.uploaded', 'prompt.submitted', 'plan.generated', 'training.started', 'training.finished', 'deployment.created', 'deployment.approved', 'deployment.rolled_back', 'endpoint_key.created']) {
      expect(actions, a).toContain(a);
    }
    const dump = JSON.stringify(res.body);
    expect(dump).not.toContain('THISISAVERYSECRETKEY');
    expect(dump).not.toContain('ROTATEDKEYVALUE');
    expect(dump).not.toContain(apiKey);
  });

  it('serves the dashboard aggregates', async () => {
    const res = await api().get(`/api/v1/workspaces/${ws}/dashboard`).set({ authorization: `Bearer ${viewer.token}` });
    expect(res.status).toBe(200);
    expect(res.body.totals.activeDeployments).toBe(1);
    expect(res.body.totals.predictions24h).toBeGreaterThan(0);
    expect(res.body.alerts.some((a: { type: string }) => a.type === 'approval_required')).toBe(true);
  });
});
