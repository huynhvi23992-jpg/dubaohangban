'use client';

import { FormEvent, useState } from 'react';
import { ConnectDatasetSchema } from '@modelforge/shared';
import { z } from 'zod';
import { api } from '@/lib/api';
import { errMsg, FieldErrors, serverFieldErrors, validate } from '@/lib/forms';
import { useSession } from '@/lib/hooks';
import { fmtBytes } from '@/lib/format';
import { Button, Field, Input, Select, Textarea } from './ui';

const MAX_MB = Number(process.env.NEXT_PUBLIC_MAX_UPLOAD_MB ?? 200);
const EXT = ['.csv', '.xlsx', '.xls', '.json', '.parquet'];
const UploadMeta = z.object({ name: z.string().trim().min(1, 'Nhập tên dữ liệu').max(120) });

export interface UploadResult {
  datasetId: string;
  versionId: string;
  version: number;
}

/** Upload a file; with datasetId it adds a new version to an existing dataset. */
export function UploadDatasetForm({ datasetId, defaultName, onDone }: { datasetId?: string; defaultName?: string; onDone: (r: UploadResult) => void }) {
  const { workspaceId } = useSession();
  const [errors, setErrors] = useState<FieldErrors>({});
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  async function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const fd = new FormData(e.currentTarget);
    const file = fd.get('file');
    const { data, errors } = validate(UploadMeta, { name: fd.get('name') });
    if (!(file instanceof File) || !file.size) errors.file = 'Chọn một tệp dữ liệu';
    else if (!EXT.some((x) => file.name.toLowerCase().endsWith(x))) errors.file = 'Chỉ hỗ trợ CSV, Excel, JSON, Parquet';
    else if (file.size > MAX_MB * 1024 * 1024) errors.file = `Tệp vượt quá ${MAX_MB} MB (${fmtBytes(file.size)})`;
    setErrors(errors);
    setFormError(null);
    if (!data || Object.keys(errors).length) return;
    const body = new FormData();
    body.set('name', data.name);
    if (datasetId) body.set('datasetId', datasetId);
    body.set('file', file as File);
    setBusy(true);
    try {
      onDone(await api<UploadResult>(`/workspaces/${workspaceId}/datasets/upload`, { method: 'POST', body }));
    } catch (err) {
      setErrors(serverFieldErrors(err));
      setFormError(errMsg(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={onSubmit} noValidate className="space-y-4">
      {formError && (
        <p role="alert" className="text-sm text-danger">
          {formError}
        </p>
      )}
      <Field label="Tên dữ liệu" error={errors.name}>
        {(p) => <Input {...p} name="name" defaultValue={defaultName} maxLength={120} required />}
      </Field>
      <Field label="Tệp dữ liệu" hint={`CSV, Excel, JSON hoặc Parquet, tối đa ${MAX_MB} MB.`} error={errors.file}>
        {(p) => <Input {...p} name="file" type="file" accept={EXT.join(',')} className="py-1.5" required />}
      </Field>
      <Button type="submit" loading={busy}>
        Tải lên
      </Button>
    </form>
  );
}

/** Connect an external source. Connection strings are encrypted server-side and never shown again. */
export function ConnectDatasetForm({ onDone }: { onDone: (r: { datasetId: string }) => void }) {
  const { workspaceId } = useSession();
  const [kind, setKind] = useState<'SQL' | 'GOOGLE_SHEETS' | 'S3'>('SQL');
  const [errors, setErrors] = useState<FieldErrors>({});
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  async function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget;
    const fd = new FormData(form);
    const raw: Record<string, unknown> = { kind, name: fd.get('name') };
    if (kind === 'SQL') Object.assign(raw, { connectionString: fd.get('connectionString'), query: fd.get('query') });
    if (kind === 'GOOGLE_SHEETS') raw.sheetUrl = fd.get('sheetUrl');
    if (kind === 'S3') raw.uri = fd.get('uri');
    const { data, errors } = validate(ConnectDatasetSchema, raw);
    setErrors(errors);
    setFormError(null);
    if (!data) return;
    setBusy(true);
    try {
      const res = await api<{ datasetId: string }>(`/workspaces/${workspaceId}/datasets/connect`, { method: 'POST', json: data });
      form.reset();
      onDone(res);
    } catch (err) {
      setErrors(serverFieldErrors(err));
      setFormError(errMsg(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={onSubmit} noValidate className="space-y-4">
      {formError && (
        <p role="alert" className="text-sm text-danger">
          {formError}
        </p>
      )}
      <Field label="Loại nguồn">
        {(p) => (
          <Select {...p} value={kind} onChange={(e) => setKind(e.target.value as typeof kind)}>
            <option value="SQL">PostgreSQL / MySQL</option>
            <option value="GOOGLE_SHEETS">Google Sheets</option>
            <option value="S3">S3 / MinIO</option>
          </Select>
        )}
      </Field>
      <Field label="Tên dữ liệu" error={errors.name}>
        {(p) => <Input {...p} name="name" maxLength={120} required />}
      </Field>
      {kind === 'SQL' && (
        <>
          <Field label="Chuỗi kết nối" hint="Được mã hoá khi lưu và không bao giờ hiển thị lại. Nên dùng tài khoản chỉ đọc." error={errors.connectionString}>
            {(p) => <Input {...p} name="connectionString" type="password" autoComplete="off" placeholder="postgresql://user:••••@host:5432/db" required />}
          </Field>
          <Field label="Câu truy vấn" hint="Chỉ một câu SELECT." error={errors.query}>
            {(p) => <Textarea {...p} name="query" rows={4} className="font-mono" placeholder="SELECT * FROM customers" required />}
          </Field>
        </>
      )}
      {kind === 'GOOGLE_SHEETS' && (
        <Field label="URL Google Sheet" hint="Sheet cần được chia sẻ ở chế độ ai có liên kết đều xem được." error={errors.sheetUrl}>
          {(p) => <Input {...p} name="sheetUrl" type="url" placeholder="https://docs.google.com/spreadsheets/d/…" required />}
        </Field>
      )}
      {kind === 'S3' && (
        <Field label="URI S3" error={errors.uri}>
          {(p) => <Input {...p} name="uri" placeholder="s3://bucket/path/data.csv" required />}
        </Field>
      )}
      <Button type="submit" loading={busy}>
        Kết nối
      </Button>
    </form>
  );
}
