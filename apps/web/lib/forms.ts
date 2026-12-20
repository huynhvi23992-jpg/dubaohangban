'use client';

import { z, type ZodTypeAny } from 'zod';
import { viErrorMap } from '@modelforge/shared';
import { ApiError } from './api';

// Web-local schemas use this package's Zod copy; give it the same Vietnamese messages.
z.setErrorMap(viErrorMap);

export type FieldErrors = Record<string, string>;

/** Client-side validation with the same Zod schemas the API uses. */
export function validate<S extends ZodTypeAny>(schema: S, value: unknown): { data?: z.infer<S>; errors: FieldErrors } {
  const r = schema.safeParse(value);
  if (r.success) return { data: r.data, errors: {} };
  const errors: FieldErrors = {};
  for (const issue of r.error.issues) {
    const key = issue.path.join('.') || '_';
    errors[key] ??= issue.message;
  }
  return { errors };
}

/** Maps a server validation error (details = Zod issues) onto field errors. */
export function serverFieldErrors(e: unknown): FieldErrors {
  if (!(e instanceof ApiError) || !Array.isArray(e.details)) return {};
  const out: FieldErrors = {};
  for (const d of e.details as { path?: string | (string | number)[]; message?: string }[]) {
    if (d?.path != null && d.message) out[Array.isArray(d.path) ? d.path.join('.') : d.path] ??= d.message;
  }
  return out;
}

export const errMsg = (e: unknown) => (e instanceof Error ? e.message : 'Đã có lỗi xảy ra');
