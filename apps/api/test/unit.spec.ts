import { afterEach, describe, expect, it, vi } from 'vitest';
import { __test as security } from '../src/common/security';
import { loadConfig } from '../src/config/config';
import { EncryptionService } from '../src/crypto/encryption.service';
import { applyConstraints, DatasetProfile, heuristicPlan, inferProblemType } from '../src/planning/heuristic';
import { extractJson, reconcile } from '../src/planning/planner.service';
import { createProvider } from '../src/providers/adapters/adapters';

const constraints = { maxTrainingMinutes: 30, interpretability: 'medium' as const, maxLatencyMs: 300, allowDeepLearning: false, shareSampleRowsWithProvider: false };

const churnProfile: DatasetProfile = {
  rowCount: 5000,
  columnCount: 6,
  columns: [
    { name: 'customer_id', semanticType: 'identifier', unique: 5000 },
    { name: 'tenure', semanticType: 'numeric', unique: 72, skew: 0.2 },
    { name: 'monthly_charges', semanticType: 'numeric', unique: 900, skew: 3.1 },
    { name: 'contract', semanticType: 'categorical', unique: 3 },
    { name: 'signup_date', semanticType: 'datetime', unique: 900 },
    { name: 'churned', semanticType: 'categorical', unique: 2 },
  ],
  warnings: [],
  target: { kind: 'categorical', distribution: { No: 0.9, Yes: 0.1 } },
};

describe('EncryptionService (envelope AES-256-GCM)', () => {
  const enc = new EncryptionService(loadConfig());

  it('round-trips and never stores plaintext', () => {
    const p = enc.encrypt('sk-proj-supersecretvalue1234', 'ws|provider:1|v1');
    expect(p.ciphertext.toString('utf8')).not.toContain('supersecret');
    expect(enc.decrypt(p, 'ws|provider:1|v1')).toBe('sk-proj-supersecretvalue1234');
  });

  it('rejects ciphertext moved to another owner (AAD binding) or tampered', () => {
    const p = enc.encrypt('secret', 'ws-a|provider:1|v1');
    expect(() => enc.decrypt(p, 'ws-b|provider:1|v1')).toThrow();
    const tampered = { ...p, ciphertext: Buffer.from(p.ciphertext.map((b) => b ^ 1)) };
    expect(() => enc.decrypt(tampered, 'ws-a|provider:1|v1')).toThrow();
  });

  it('re-wraps data keys under a new KEK', () => {
    const p = enc.encrypt('rotate-me', 'aad');
    const rewrapped = { ...p, ...enc.rewrap(p) };
    expect(enc.decrypt(rewrapped, 'aad')).toBe('rotate-me');
  });
});

describe('SSRF guard', () => {
  it.each(['10.0.0.1', '127.0.0.1', '169.254.169.254', '172.20.1.1', '192.168.1.5', '::1', '::ffff:10.0.0.1', 'fd00::1'])('blocks %s', (ip) => {
    expect(security.isPrivateIp(ip)).toBe(true);
  });
  it('allows public addresses', () => {
    expect(security.isPrivateIp('8.8.8.8')).toBe(false);
  });
});

describe('planner', () => {
  it('extracts JSON from fenced model output', () => {
    expect(extractJson('Here you go:\n```json\n{"a":1}\n```')).toEqual({ a: 1 });
    expect(() => extractJson('no json')).toThrow();
  });

  it('infers problem types from Vietnamese prompts', () => {
    expect(inferProblemType('Dự báo doanh số tuần tới', churnProfile, 'tenure')).toBe('timeseries_forecasting');
    expect(inferProblemType('Phân khúc khách hàng', churnProfile, null)).toBe('clustering');
    expect(inferProblemType('Dự đoán khách hàng rời bỏ', churnProfile, 'churned')).toBe('classification');
  });

  it('builds a leakage-safe heuristic plan for churn', () => {
    const spec = heuristicPlan(churnProfile, { prompt: 'Xây dựng mô hình dự đoán khách hàng rời bỏ (churned) từ CSV', constraints });
    expect(spec.problemType).toBe('classification');
    expect(spec.target).toBe('churned');
    expect(spec.excludeColumns).toContain('customer_id');
    expect(spec.preprocessing.imbalance).toBe('class_weight');
    expect(spec.preprocessing.scaling).toBe('robust');
    expect(spec.metrics.primary).toBe('f1');
  });

  it('reconcile drops hallucinated columns and enforces constraints', () => {
    const base = heuristicPlan(churnProfile, { prompt: 'churn churned', constraints });
    const aiSpec = { ...base, features: ['tenure', 'ghost_column', 'churned'].filter((f) => f !== 'churned'), candidates: [{ algorithm: 'xgboost' as const, params: {} }, { algorithm: 'mlp_torch' as const, params: {} }] };
    const warnings: string[] = [];
    const out = reconcile(aiSpec, churnProfile, { prompt: 'x', constraints: { ...constraints, interpretability: 'high' } }, warnings);
    expect(out.features).toEqual(['tenure']);
    expect(out.candidates.map((c) => c.algorithm)).not.toContain('mlp_torch');
    expect(out.candidates.map((c) => c.algorithm)).not.toContain('xgboost');
    expect(warnings.length).toBeGreaterThan(0);
  });

  it('applyConstraints never returns an empty candidate list', () => {
    expect(applyConstraints('classification', ['xgboost'], { ...constraints, interpretability: 'high' })).toEqual(['logistic_regression']);
  });
});

describe('provider adapters', () => {
  afterEach(() => vi.restoreAllMocks());

  const capture = (response: unknown) =>
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify(response), { status: 200, headers: { 'content-type': 'application/json' } }));

  it('OpenAI sends bearer auth and json mode', async () => {
    const spy = capture({ choices: [{ message: { content: '{}' } }], model: 'gpt-x', usage: { prompt_tokens: 3, completion_tokens: 1 } });
    const res = await createProvider('OPENAI', { apiKey: 'sk-test-123456', defaultModel: 'gpt-x' }).chat({ messages: [{ role: 'user', content: 'hi' }], json: true });
    const [url, init] = spy.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://api.openai.com/v1/chat/completions');
    expect((init.headers as Record<string, string>).authorization).toBe('Bearer sk-test-123456');
    expect(JSON.parse(init.body as string).response_format).toEqual({ type: 'json_object' });
    expect(res.usage).toEqual({ promptTokens: 3, completionTokens: 1 });
  });

  it('Anthropic uses x-api-key and a top-level system prompt', async () => {
    const spy = capture({ content: [{ type: 'text', text: 'ok' }], model: 'claude', usage: { input_tokens: 5, output_tokens: 2 } });
    await createProvider('ANTHROPIC', { apiKey: 'sk-ant-xyz', defaultModel: 'claude-sonnet-5-5' }).chat({ messages: [{ role: 'system', content: 'sys' }, { role: 'user', content: 'hi' }] });
    const [url, init] = spy.mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(init.body as string);
    expect(url).toBe('https://api.anthropic.com/v1/messages');
    expect((init.headers as Record<string, string>)['x-api-key']).toBe('sk-ant-xyz');
    expect(body.system).toBe('sys');
    expect(body.messages).toEqual([{ role: 'user', content: 'hi' }]);
  });

  it('Gemini keeps the key out of the URL', async () => {
    const spy = capture({ candidates: [{ content: { parts: [{ text: 'ok' }] } }] });
    await createProvider('GEMINI', { apiKey: 'AIzaSECRET', defaultModel: 'gemini-2.0-flash' }).chat({ messages: [{ role: 'user', content: 'hi' }] });
    const [url, init] = spy.mock.calls[0] as [string, RequestInit];
    expect(url).not.toContain('AIzaSECRET');
    expect((init.headers as Record<string, string>)['x-goog-api-key']).toBe('AIzaSECRET');
  });

  it('Azure targets the deployment and api-key header', async () => {
    const spy = capture({ choices: [{ message: { content: 'ok' } }], model: 'gpt' });
    await createProvider('AZURE_OPENAI', { apiKey: 'azkey123', baseUrl: 'https://acme.openai.azure.com', defaultModel: 'prod-gpt' }).chat({ messages: [{ role: 'user', content: 'hi' }] });
    const [url, init] = spy.mock.calls[0] as [string, RequestInit];
    expect(url).toMatch(/^https:\/\/acme\.openai\.azure\.com\/openai\/deployments\/prod-gpt\/chat\/completions\?api-version=/);
    expect((init.headers as Record<string, string>)['api-key']).toBe('azkey123');
  });

  it('scrubs secrets from provider error messages and does not retry 4xx', async () => {
    const spy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('invalid key sk-proj-ABCDEFGHIJKLMNOPQRSTUV', { status: 401 }));
    await expect(createProvider('OPENAI', { apiKey: 'k', defaultModel: 'm' }).chat({ messages: [{ role: 'user', content: 'x' }] })).rejects.toThrow(/\[REDACTED\]/);
    expect(spy).toHaveBeenCalledTimes(1);
  });
});

describe('BigInt JSON serialization', () => {
  it('serializes Prisma BigInt fields (e.g. sizeBytes) without throwing', async () => {
    await import('../src/common/bigint-json');
    expect(JSON.stringify({ sizeBytes: 1234n })).toBe('{"sizeBytes":1234}');
    expect(JSON.stringify({ big: 2n ** 60n })).toBe(`{"big":"${(2n ** 60n).toString()}"}`);
  });
});
