'use client';

import { FormEvent, useState } from 'react';
import { CreateDeploymentSchema } from '@modelforge/shared';
import { api } from '@/lib/api';
import { errMsg, FieldErrors, serverFieldErrors, validate } from '@/lib/forms';
import { useSession } from '@/lib/hooks';
import { Button, Field, Input, Select } from './ui';

export function CreateDeploymentForm({ versions, defaultVersionId, onDone }: { versions: { id: string; label: string }[]; defaultVersionId?: string; onDone: (d: { id: string }) => void }) {
  const { workspaceId } = useSession();
  const [errors, setErrors] = useState<FieldErrors>({});
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [env, setEnv] = useState<'STAGING' | 'PRODUCTION'>('STAGING');

  async function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const fd = new FormData(e.currentTarget);
    const { data, errors } = validate(CreateDeploymentSchema, {
      modelVersionId: fd.get('modelVersionId'),
      name: fd.get('name'),
      environment: env,
      rateLimitPerMinute: Number(fd.get('rateLimitPerMinute')),
      logPayloads: fd.get('logPayloads') === 'on',
    });
    setErrors(errors);
    setFormError(null);
    if (!data) return;
    setBusy(true);
    try {
      onDone(await api<{ id: string }>(`/workspaces/${workspaceId}/deployments`, { method: 'POST', json: data }));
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
      <Field label="Phiên bản mô hình" error={errors.modelVersionId}>
        {(p) => (
          <Select {...p} name="modelVersionId" defaultValue={defaultVersionId}>
            {versions.map((v) => (
              <option key={v.id} value={v.id}>
                {v.label}
              </option>
            ))}
          </Select>
        )}
      </Field>
      <Field label="Tên triển khai" error={errors.name}>
        {(p) => <Input {...p} name="name" maxLength={80} placeholder="churn-api" required />}
      </Field>
      <Field label="Môi trường" hint={env === 'PRODUCTION' ? 'Production cần một người khác có quyền duyệt phê duyệt trước khi chạy.' : 'Staging được kích hoạt ngay.'}>
        {(p) => (
          <Select {...p} value={env} onChange={(e) => setEnv(e.target.value as typeof env)}>
            <option value="STAGING">Staging</option>
            <option value="PRODUCTION">Production</option>
          </Select>
        )}
      </Field>
      <Field label="Giới hạn yêu cầu mỗi phút (theo API key)" error={errors.rateLimitPerMinute}>
        {(p) => <Input {...p} name="rateLimitPerMinute" type="number" min={1} max={100000} defaultValue={600} />}
      </Field>
      <label className="flex items-start gap-2 text-sm">
        <input type="checkbox" name="logPayloads" className="mt-1" />
        <span>
          Lưu payload dự đoán
          <span className="block text-xs text-subtle">Mặc định tắt. Khi bật, các trường giống bí mật vẫn được che trước khi lưu.</span>
        </span>
      </label>
      <Button type="submit" loading={busy}>
        Tạo triển khai
      </Button>
    </form>
  );
}
