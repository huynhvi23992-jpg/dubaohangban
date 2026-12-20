/**
 * OpenTelemetry bootstrap – must be imported before anything else so auto-instrumentation can
 * patch http, express, pg (Prisma), ioredis and fetch. Enabled when OTEL_EXPORTER_OTLP_ENDPOINT is set.
 */
import { getNodeAutoInstrumentations } from '@opentelemetry/auto-instrumentations-node';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { NodeSDK } from '@opentelemetry/sdk-node';

let sdk: NodeSDK | undefined;

if (process.env.OTEL_EXPORTER_OTLP_ENDPOINT) {
  sdk = new NodeSDK({
    serviceName: process.env.OTEL_SERVICE_NAME ?? 'modelforge-api',
    traceExporter: new OTLPTraceExporter({ url: `${process.env.OTEL_EXPORTER_OTLP_ENDPOINT.replace(/\/$/, '')}/v1/traces` }),
    instrumentations: [
      getNodeAutoInstrumentations({
        '@opentelemetry/instrumentation-fs': { enabled: false },
        '@opentelemetry/instrumentation-http': {
          // Never record auth headers as span attributes.
          headersToSpanAttributes: { client: { requestHeaders: ['x-correlation-id'] }, server: { requestHeaders: ['x-correlation-id'] } },
        },
      }),
    ],
  });
  sdk.start();
  process.on('SIGTERM', () => void sdk?.shutdown());
}

export {};
