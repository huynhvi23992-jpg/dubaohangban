import { Global, HttpException, HttpStatus, Inject, Injectable, Module } from '@nestjs/common';
import { redactText } from '@modelforge/shared';
import { correlationId } from '../common/context';
import { APP_CONFIG, AppConfig } from '../config/config';

export interface MlJobStatus {
  jobId: string;
  status: 'QUEUED' | 'RUNNING' | 'SUCCEEDED' | 'FAILED' | 'CANCELLED';
  progress: number;
  message: string;
  result?: Record<string, unknown> | null;
  error?: string | null;
}

export class MlServiceError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly body?: unknown,
  ) {
    super(message);
  }
}

/** Typed client for the internal Python ML service (service-to-service bearer token + correlation id). */
@Injectable()
export class MlClient {
  constructor(@Inject(APP_CONFIG) private readonly cfg: AppConfig) {}

  async request<T>(method: 'GET' | 'POST', path: string, body?: unknown, timeoutMs = 120_000): Promise<T> {
    const res = await fetch(`${this.cfg.ML_SERVICE_URL}${path}`, {
      method,
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${this.cfg.ML_SERVICE_TOKEN}`,
        ...(correlationId() ? { 'x-correlation-id': correlationId() as string } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    }).catch((err: Error) => {
      throw new MlServiceError(`ML service không phản hồi: ${err.name}`, 503);
    });
    const text = await res.text();
    const json = text ? JSON.parse(text) : undefined;
    if (!res.ok) throw new MlServiceError(redactText(JSON.stringify(json ?? text).slice(0, 1000)), res.status, json);
    return json as T;
  }

  profile(datasetUri: string, format: string, targetColumn?: string | null) {
    return this.request<Record<string, unknown>>('POST', '/v1/profile', { dataset: { uri: datasetUri, format }, targetColumn: targetColumn ?? null }, 600_000);
  }

  submitTraining(payload: Record<string, unknown>) {
    return this.request<{ jobId: string }>('POST', '/v1/jobs/train', payload);
  }

  submitBatch(payload: Record<string, unknown>) {
    return this.request<{ jobId: string }>('POST', '/v1/jobs/batch', payload);
  }

  job(jobId: string) {
    return this.request<MlJobStatus>('GET', `/v1/jobs/${encodeURIComponent(jobId)}`);
  }

  cancel(jobId: string) {
    return this.request<{ cancelled: boolean }>('POST', `/v1/jobs/${encodeURIComponent(jobId)}/cancel`, {});
  }

  async predict(artifactUri: string, artifactSha256: string, records: unknown[]) {
    try {
      return await this.request<{ predictions: unknown[] }>('POST', '/v1/predict', { artifactUri, artifactSha256, records }, 30_000);
    } catch (err) {
      if (err instanceof MlServiceError && err.status === 422) {
        throw new HttpException({ message: 'Dữ liệu đầu vào không hợp lệ', error: 'invalid_input', details: (err.body as { details?: unknown })?.details }, HttpStatus.UNPROCESSABLE_ENTITY);
      }
      throw err;
    }
  }

  drift(artifactUri: string, artifactSha256: string, records: unknown[], predictions?: unknown[]) {
    return this.request<Record<string, unknown>>('POST', '/v1/drift', { artifactUri, artifactSha256, records, predictions }, 120_000);
  }

  extractSql(connectionString: string, query: string, outputUri: string) {
    return this.request<{ uri: string; sha256: string; rowCount: number; columnCount: number }>('POST', '/v1/extract/sql', { connectionString, query, outputUri }, 600_000);
  }

  salesForecast(datasetUri: string, format: string, opts: { level: string; horizon: number; excludeZeroPrice: boolean; subtractReturns: boolean; maxUnitsPerOrder: number }) {
    return this.request<Record<string, unknown>>('POST', '/v1/forecast/sales', { dataset: { uri: datasetUri, format }, ...opts }, 180_000);
  }

  codegen(spec: unknown, datasetFormat: string, modelName: string) {
    return this.request<Record<string, string>>('POST', '/v1/codegen', { spec, datasetFormat, modelName });
  }
}

@Global()
@Module({ providers: [MlClient], exports: [MlClient] })
export class MlModule {}
