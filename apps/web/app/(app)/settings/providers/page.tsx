'use client';

import { Activity, KeyRound, Plus, Trash2 } from 'lucide-react';
import { FormEvent, useState } from 'react';
import { CreateProviderSchema, PROVIDER_KINDS, RotateProviderKeySchema } from '@modelforge/shared';
import { useToast } from '@/components/toast';
import { Button, Card, EmptyState, ErrorState, Field, Input, LoadingState, Modal, PageHeader, Select, StatusBadge } from '@/components/ui';
import { api } from '@/lib/api';
import { fmtDate, fmtInt } from '@/lib/format';
import { errMsg, FieldErrors, serverFieldErrors, validate } from '@/lib/forms';
import { useSession, useWsApi } from '@/lib/hooks';
import { useCan } from '@/lib/perm';
import type { Provider } from '@/lib/types';

const KIND_LABEL: Record<string, string> = {
  OPENAI: 'OpenAI',
  ANTHROPIC: 'Anthropic',
  GEMINI: 'Google Gemini',
  AZURE_OPENAI: 'Azure OpenAI',
  HUGGINGFACE: 'Hugging Face',
  OPENAI_COMPATIBLE: 'Tương thích OpenAI',
};
const MODEL_HINT: Record<string, string> = {
  OPENAI: 'gpt-4o-mini',
  ANTHROPIC: 'claude-sonnet-5-5',
  GEMINI: 'gemini-2.0-flash',
  AZURE_OPENAI: 'tên deployment trên Azure',
  HUGGINGFACE: 'meta-llama/Llama-3.1-8B-Instruct',
  OPENAI_COMPATIBLE: 'tên model của endpoint',
};

const numOrNull = (v: FormDataEntryValue | null) => (v === null || String(v).trim() === '' ? null : Number(v));

export default function ProvidersPage() {
  const { data, error, loading, reload } = useWsApi<Provider[]>('/providers');
  const { workspaceId } = useSession();
  const can = useCan();
  const toast = useToast();
  const manage = can('provider:manage');
  const [createOpen, setCreateOpen] = useState(false);
  const [kind, setKind] = useState<(typeof PROVIDER_KINDS)[number]>('OPENAI');
  const [errors, setErrors] = useState<FieldErrors>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [rotateFor, setRotateFor] = useState<Provider | null>(null);
  const [deleteFor, setDeleteFor] = useState<Provider | null>(null);
  const base = `/workspaces/${workspaceId}/providers`;

  async function act<T>(key: string, fn: () => Promise<T>, ok?: string) {
    setBusy(key);
    try {
      const r = await fn();
      if (ok) toast('success', ok);
      reload();
      return r;
    } catch (e) {
      toast('error', errMsg(e));
    } finally {
      setBusy(null);
    }
  }

  async function create(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget;
    const fd = new FormData(form);
    const raw = {
      name: fd.get('name'),
      kind,
      apiKey: fd.get('apiKey'),
      baseUrl: (fd.get('baseUrl') as string) || undefined,
      defaultModel: fd.get('defaultModel'),
      azureApiVersion: (fd.get('azureApiVersion') as string) || undefined,
      monthlyRequestLimit: numOrNull(fd.get('monthlyRequestLimit')),
      monthlyTokenLimit: numOrNull(fd.get('monthlyTokenLimit')),
    };
    const { data, errors } = validate(CreateProviderSchema, raw);
    setErrors(errors);
    setFormError(null);
    if (!data) return;
    setBusy('create');
    try {
      await api(base, { method: 'POST', json: data });
      form.reset(); // drop the key from the DOM as soon as it is stored
      setCreateOpen(false);
      toast('success', 'Đã lưu nhà cung cấp; key được mã hoá và đã kiểm tra kết nối');
      reload();
    } catch (err) {
      setErrors(serverFieldErrors(err));
      setFormError(errMsg(err));
    } finally {
      setBusy(null);
    }
  }

  async function rotate(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!rotateFor) return;
    const form = e.currentTarget;
    const { data, errors } = validate(RotateProviderKeySchema, { apiKey: new FormData(form).get('apiKey') });
    setErrors(errors);
    if (!data) return;
    const r = await act('rotate', () => api(`${base}/${rotateFor.id}/rotate-key`, { method: 'POST', json: data }), 'Đã thay key mới; key cũ bị thu hồi');
    if (r !== undefined) {
      form.reset();
      setRotateFor(null);
    }
  }

  const addBtn = manage && (
    <Button
      onClick={() => {
        setErrors({});
        setFormError(null);
        setCreateOpen(true);
      }}
    >
      <Plus className="h-4 w-4" aria-hidden />
      Thêm nhà cung cấp
    </Button>
  );

  return (
    <>
      <PageHeader title="Nhà cung cấp AI" description="API key được mã hoá AES-256-GCM khi lưu, chỉ hiển thị 4 ký tự cuối và không bao giờ trả về trình duyệt." actions={addBtn} />
      {loading && !data ? (
        <LoadingState />
      ) : error ? (
        <ErrorState error={error} onRetry={reload} />
      ) : !data?.length ? (
        <EmptyState icon={<KeyRound className="h-8 w-8" />} title="Chưa có nhà cung cấp AI" description="Không bắt buộc: không có nhà cung cấp, ModelForge dùng bộ lập kế hoạch heuristic nội bộ." action={addBtn} />
      ) : (
        <div className="grid gap-4 lg:grid-cols-2">
          {data.map((p) => (
            <Card key={p.id} title={p.name} actions={<StatusBadge status={p.status} />}>
              <dl className="grid grid-cols-2 gap-x-4 gap-y-2 text-sm">
                <dt className="text-subtle">Loại</dt>
                <dd>{KIND_LABEL[p.kind] ?? p.kind}</dd>
                <dt className="text-subtle">Model mặc định</dt>
                <dd className="font-mono text-xs">{p.defaultModel}</dd>
                {p.baseUrl && (
                  <>
                    <dt className="text-subtle">Base URL</dt>
                    <dd className="truncate font-mono text-xs">{p.baseUrl}</dd>
                  </>
                )}
                <dt className="text-subtle">API key</dt>
                <dd className="font-mono text-xs">
                  {p.keyPreview ?? '••••'} <span className="text-subtle">(v{p.keyVersion ?? '?'})</span>
                </dd>
                <dt className="text-subtle">Kiểm tra gần nhất</dt>
                <dd>
                  {fmtDate(p.lastHealthAt)}
                  {p.lastHealthLatencyMs != null && <span className="text-subtle"> · {p.lastHealthLatencyMs} ms</span>}
                </dd>
                <dt className="text-subtle">Tháng này</dt>
                <dd>
                  {fmtInt(p.usage?.requests ?? 0)} yêu cầu{p.monthlyRequestLimit ? ` / ${fmtInt(p.monthlyRequestLimit)}` : ''} · {fmtInt(p.usage?.tokens ?? 0)} token
                  {p.monthlyTokenLimit ? ` / ${fmtInt(p.monthlyTokenLimit)}` : ''}
                </dd>
              </dl>
              {p.lastHealthError && (
                <p role="status" className="mt-3 text-xs text-danger">
                  Lỗi gần nhất: {p.lastHealthError}
                </p>
              )}
              <div className="mt-4 flex flex-wrap gap-2">
                {can('provider:use') && (
                  <Button size="sm" variant="secondary" loading={busy === `h-${p.id}`} onClick={() => act(`h-${p.id}`, () => api(`${base}/${p.id}/health`, { method: 'POST' }), 'Đã kiểm tra kết nối')}>
                    <Activity className="h-4 w-4" aria-hidden />
                    Kiểm tra kết nối
                  </Button>
                )}
                {manage && (
                  <>
                    <Button
                      size="sm"
                      variant="secondary"
                      onClick={() => {
                        setErrors({});
                        setRotateFor(p);
                      }}
                    >
                      <KeyRound className="h-4 w-4" aria-hidden />
                      Thay key
                    </Button>
                    <Button size="sm" variant="ghost" onClick={() => setDeleteFor(p)}>
                      <Trash2 className="h-4 w-4" aria-hidden />
                      Xoá
                    </Button>
                  </>
                )}
              </div>
            </Card>
          ))}
        </div>
      )}

      <Modal open={createOpen} onClose={() => setCreateOpen(false)} title="Thêm nhà cung cấp AI">
        <form onSubmit={create} noValidate autoComplete="off" className="space-y-4">
          {formError && (
            <p role="alert" className="text-sm text-danger">
              {formError}
            </p>
          )}
          <Field label="Loại">
            {(p) => (
              <Select {...p} value={kind} onChange={(e) => setKind(e.target.value as typeof kind)}>
                {PROVIDER_KINDS.map((k) => (
                  <option key={k} value={k}>
                    {KIND_LABEL[k]}
                  </option>
                ))}
              </Select>
            )}
          </Field>
          <Field label="Tên hiển thị" error={errors.name}>
            {(p) => <Input {...p} name="name" maxLength={80} placeholder={`${KIND_LABEL[kind]} – chính`} />}
          </Field>
          <Field label="API key" hint="Chỉ gửi một lần qua HTTPS; máy chủ mã hoá trước khi lưu và không hiển thị lại." error={errors.apiKey}>
            {(p) => <Input {...p} name="apiKey" type="password" autoComplete="new-password" spellCheck={false} maxLength={500} />}
          </Field>
          {(kind === 'AZURE_OPENAI' || kind === 'OPENAI_COMPATIBLE' || kind === 'HUGGINGFACE') && (
            <Field label={kind === 'HUGGINGFACE' ? 'Base URL (tuỳ chọn)' : 'Base URL'} hint="Phải là HTTPS công khai; địa chỉ nội bộ bị chặn để chống SSRF." error={errors.baseUrl}>
              {(p) => <Input {...p} name="baseUrl" type="url" placeholder="https://…" />}
            </Field>
          )}
          {kind === 'AZURE_OPENAI' && (
            <Field label="Azure API version" error={errors.azureApiVersion}>
              {(p) => <Input {...p} name="azureApiVersion" placeholder="2024-10-21" maxLength={40} />}
            </Field>
          )}
          <Field label="Model mặc định" error={errors.defaultModel}>
            {(p) => <Input {...p} name="defaultModel" maxLength={120} placeholder={MODEL_HINT[kind]} />}
          </Field>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Giới hạn yêu cầu/tháng" error={errors.monthlyRequestLimit}>
              {(p) => <Input {...p} name="monthlyRequestLimit" type="number" min={1} placeholder="Không giới hạn" />}
            </Field>
            <Field label="Giới hạn token/tháng" error={errors.monthlyTokenLimit}>
              {(p) => <Input {...p} name="monthlyTokenLimit" type="number" min={1} placeholder="Không giới hạn" />}
            </Field>
          </div>
          <Button type="submit" loading={busy === 'create'}>
            Lưu và kiểm tra
          </Button>
        </form>
      </Modal>

      <Modal open={rotateFor !== null} onClose={() => setRotateFor(null)} title={`Thay API key: ${rotateFor?.name ?? ''}`}>
        <form onSubmit={rotate} noValidate autoComplete="off" className="space-y-4">
          <p className="text-sm text-subtle">Key hiện tại ({rotateFor?.keyPreview}) sẽ bị thu hồi ngay khi key mới được lưu.</p>
          <Field label="API key mới" error={errors.apiKey}>
            {(p) => <Input {...p} name="apiKey" type="password" autoComplete="new-password" spellCheck={false} maxLength={500} />}
          </Field>
          <Button type="submit" loading={busy === 'rotate'}>
            Thay key
          </Button>
        </form>
      </Modal>

      <Modal
        open={deleteFor !== null}
        onClose={() => setDeleteFor(null)}
        title="Xoá nhà cung cấp?"
        footer={
          <>
            <Button variant="secondary" onClick={() => setDeleteFor(null)}>
              Huỷ
            </Button>
            <Button
              variant="danger"
              loading={busy === 'delete'}
              onClick={async () => {
                if (!deleteFor) return;
                await act('delete', () => api(`${base}/${deleteFor.id}`, { method: 'DELETE' }), 'Đã xoá nhà cung cấp và thu hồi key');
                setDeleteFor(null);
              }}
            >
              Xoá
            </Button>
          </>
        }
      >
        <p className="text-sm">“{deleteFor?.name}” sẽ bị gỡ và key được thu hồi. Dự án đang dùng sẽ chuyển sang lập kế hoạch heuristic.</p>
      </Modal>
    </>
  );
}
