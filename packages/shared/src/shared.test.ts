import { describe, expect, it } from 'vitest';
import { hasPermission, maskSecret, ModelSpecSchema, redactObject, redactText, RegisterSchema } from './index';

describe('rbac', () => {
  it('viewer is read-only', () => {
    expect(hasPermission('VIEWER', 'dataset:read')).toBe(true);
    expect(hasPermission('VIEWER', 'dataset:write')).toBe(false);
    expect(hasPermission('VIEWER', 'audit:read')).toBe(false);
  });
  it('only owner/admin approve production', () => {
    expect(hasPermission('OWNER', 'deployment:approve')).toBe(true);
    expect(hasPermission('ADMIN', 'deployment:approve')).toBe(true);
    expect(hasPermission('DATA_SCIENTIST', 'deployment:approve')).toBe(false);
    expect(hasPermission('ADMIN', 'workspace:delete')).toBe(false);
  });
});

describe('redaction', () => {
  it('masks secrets', () => {
    expect(maskSecret('sk-abcdefghijklmnop1234')).toBe('sk-…1234');
    expect(maskSecret('short')).not.toContain('short');
  });
  it('redacts keys and inline tokens', () => {
    const out = redactObject({ apiKey: 'sk-123', nested: { note: 'use Bearer abc.def.ghi', password: 'x' } });
    expect(out.apiKey).toBe('[REDACTED]');
    expect(out.nested.password).toBe('[REDACTED]');
    expect(out.nested.note).toBe('use [REDACTED]');
    const usage = redactObject({ promptTokens: 900, maxTokens: 10, secretRef: 'provider:1', refreshToken: 'abc' });
    expect(usage).toEqual({ promptTokens: 900, maxTokens: 10, secretRef: 'provider:1', refreshToken: '[REDACTED]' });
    expect(redactText('key sk-proj-ABCDEFGHIJKLMNOPQRST')).toBe('key [REDACTED]');
    expect(redactText('postgres://u:p4ss@db:5432/x')).toBe('[REDACTED]db:5432/x');
  });
});

describe('ModelSpec', () => {
  const base = {
    problemType: 'classification',
    objective: 'churn',
    target: 'churned',
    candidates: [{ algorithm: 'xgboost' }],
    metrics: { primary: 'f1' },
  } as const;
  it('accepts a valid spec with defaults', () => {
    const spec = ModelSpecSchema.parse(base);
    expect(spec.split.seed).toBe(42);
    expect(spec.preprocessing.scaling).toBe('standard');
  });
  it('rejects algorithm mismatch and target leakage', () => {
    expect(ModelSpecSchema.safeParse({ ...base, candidates: [{ algorithm: 'kmeans' }] }).success).toBe(false);
    expect(ModelSpecSchema.safeParse({ ...base, features: ['churned'] }).success).toBe(false);
  });
});

describe('RegisterSchema', () => {
  it('enforces strong passwords and strips markup', () => {
    expect(RegisterSchema.safeParse({ email: 'a@b.co', password: 'weak', name: 'A' }).success).toBe(false);
    const ok = RegisterSchema.parse({ email: ' A@B.co ', password: 'Str0ngPassword!', name: '<b>An</b>' });
    expect(ok.email).toBe('a@b.co');
    expect(ok.name).toBe('bAn/b');
  });
});

describe('Vietnamese validation messages', () => {
  it('translates built-in Zod messages', async () => {
    const { CreateProviderSchema, LoginSchema } = await import('./index');
    const r = CreateProviderSchema.safeParse({ name: '', kind: 'OPENAI', apiKey: 'x', defaultModel: '' });
    expect(r.success).toBe(false);
    const msgs = r.success ? [] : r.error.issues.map((i) => i.message);
    expect(msgs).toContain('Trường này là bắt buộc');
    expect(msgs).toContain('Tối thiểu 8 ký tự');
    const l = LoginSchema.safeParse({ email: 'not-an-email', password: 'x' });
    expect(l.success ? '' : l.error.issues[0].message).toBe('Email không hợp lệ');
  });
});

describe('CreateSalesForecastSchema', () => {
  it('applies defaults and validates the horizon', async () => {
    const { CreateSalesForecastSchema } = await import('./index');
    const id = '6f1c2d3e-4b5a-4c6d-8e7f-0a1b2c3d4e5f';
    const ok = CreateSalesForecastSchema.parse({ datasetVersionId: id, name: ' Tuần tới <b> ' });
    expect(ok).toMatchObject({ level: 'model', horizon: 7, excludeZeroPrice: true, subtractReturns: false, maxUnitsPerOrder: 50, name: 'Tuần tới b' });
    expect(CreateSalesForecastSchema.safeParse({ datasetVersionId: id, name: 'x', horizon: 60 }).success).toBe(false);
    const missing = CreateSalesForecastSchema.safeParse({ name: 'x' });
    expect(missing.success ? '' : missing.error.issues[0].message).toBe('Hãy chọn bộ dữ liệu đơn hàng');
  });
});
