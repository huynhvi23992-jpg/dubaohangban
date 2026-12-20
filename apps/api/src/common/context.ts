import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';

export interface RequestContext {
  correlationId: string;
  ip?: string;
  userAgent?: string;
  userId?: string;
}

export const requestContext = new AsyncLocalStorage<RequestContext>();

export function currentContext(): RequestContext | undefined {
  return requestContext.getStore();
}

export function correlationId(): string | undefined {
  return requestContext.getStore()?.correlationId;
}

const VALID_ID = /^[A-Za-z0-9._-]{8,128}$/;

/** Accepts an inbound x-correlation-id (if well-formed) or generates one, and exposes it via ALS. */
export function correlationMiddleware(req: Request, res: Response, next: NextFunction): void {
  const inbound = req.header('x-correlation-id');
  const id = inbound && VALID_ID.test(inbound) ? inbound : randomUUID();
  (req as Request & { id?: string }).id = id;
  res.setHeader('x-correlation-id', id);
  requestContext.run({ correlationId: id, ip: req.ip, userAgent: req.header('user-agent')?.slice(0, 300) }, () => next());
}

/** Run background work (queue jobs) with its own correlation id. */
export function runWithContext<T>(ctx: RequestContext, fn: () => Promise<T>): Promise<T> {
  return requestContext.run(ctx, fn);
}
