'use client';

import { AlertTriangle, Check, Copy, KeyRound, Play, RotateCcw, Square, Upload } from 'lucide-react';
import { useParams } from 'next/navigation';
import { FormEvent, useState } from 'react';
import { CreateEndpointKeySchema, ReviewDecisionSchema } from '@modelforge/shared';
import { z } from 'zod';
import { BarChart, LineChart } from '@/components/charts';
import { useToast } from '@/components/toast';
import { Badge, Button, Card, EmptyState, ErrorState, Field, Input, LoadingState, Modal, PageHeader, Progress, Select, StatusBadge, Table, Td, Textarea } from '@/components/ui';
import { api } from '@/lib/api';
import { ALGO_LABELS, fmtDate, fmtInt, fmtNumber } from '@/lib/format';
import { errMsg, FieldErrors, validate } from '@/lib/forms';
import { useSession, useWsApi } from '@/lib/hooks';
import { useCan } from '@/lib/perm';
import type { BatchJob, Deployment, DeploymentMetrics, Revision } from '@/lib/types';

const SettingsSchema = z.object({ rateLimitPerMinute: z.number().int().min(1, 'Tối thiểu 1').max(100_000, 'Tối đa 100.000'), logPayloads: z.boolean() });

function CopyButton({ text, label }: { text: string; label: string }) {
  const [ok, setOk] = useState(false);
  return (
    <Button
      size="sm"
      variant="secondary"
      onClick={async () => {
        await navigator.clipboard.writeText(text);
        setOk(true);
        setTimeout(() => setOk(false), 1500);
      }}
    >
      {ok ? <Check className="h-4 w-4" aria-hidden /> : <Copy className="h-4 w-4" aria-hidden />}
      {ok ? 'Đã chép' : label}
    </Button>
  );
}

export default function DeploymentDetailPage() {
  const { id } = useParams<{ id: string }>();
  const { workspaceId, me } = useSession();
  const can = useCan();
  const toast = useToast();
  const dep = useWsApi<Deployment>(`/deployments/${id}`, [id], 15_000);
  const [hours, setHours] = useState(24);
  const metrics = useWsApi<DeploymentMetrics>(can('monitoring:read') ? `/deployments/${id}/metrics?hours=${hours}` : null, [id, hours], 60_000);
  const batches = useWsApi<BatchJob[]>(`/deployments/${id}/batch`, [id], 10_000);
  const [busy, setBusy] = useState<string | null>(null);
  const [review, setReview] = useState<{ rev: Revision; approve: boolean } | null>(null);
  const [comment, setComment] = useState('');
  const [keyOpen, setKeyOpen] = useState(false);
  const [keyErrors, setKeyErrors] = useState<FieldErrors>({});
  const [newKey, setNewKey] = useState<{ apiKey: string; name: string } | null>(null);
  const [settingsErr, setSettingsErr] = useState<FieldErrors>({});
  const [rollbackOpen, setRollbackOpen] = useState(false);

  if (dep.loading && !dep.data) return <LoadingState rows={6} />;
  if (dep.error) return <ErrorState error={dep.error} onRetry={dep.reload} />;
  if (!dep.data) return null;
  const d = dep.data;
  const base = `/workspaces/${workspaceId}/deployments/${d.id}`;
  const active = d.revisions.find((r) => r.id === d.activeRevisionId);
  const pending = d.revisions.filter((r) => r.status === 'PENDING_APPROVAL');
  const rollbackTargets = d.revisions.filter((r) => ['SUPERSEDED', 'ROLLED_BACK'].includes(r.status));
  const canRollback = can('deployment:write') && (d.environment === 'STAGING' || can('deployment:approve'));
  const predictUrl = typeof window === 'undefined' ? `/api/v1/predict/${d.slug}` : `${window.location.origin}/api/v1/predict/${d.slug}`;
  const sampleInput = Object.fromEntries((active?.modelVersion.signature?.inputs ?? []).slice(0, 4).map((i) => [i.name, i.type === 'numeric' ? 0 : '…']));
  const curl = `curl -X POST ${predictUrl} \\\n  -H "x-api-key: $MF_API_KEY" \\\n  -H "content-type: application/json" \\\n  -d '${JSON.stringify({ records: [sampleInput] })}'`;

  async function act<T>(key: string, fn: () => Promise<T>, ok: string): Promise<T | undefined> {
    setBusy(key);
    try {
      const r = await fn();
      toast('success', ok);
      dep.reload();
      return r;
    } catch (e) {
      toast('error', errMsg(e));
    } finally {
      setBusy(null);
    }
  }

  async function submitReview() {
    if (!review) return;
    const { data, errors } = validate(ReviewDecisionSchema, { approve: review.approve, comment: comment || undefined });
    if (!data) return toast('error', Object.values(errors)[0]);
    const ok = await act('review', () => api(`${base}/revisions/${review.rev.id}/review`, { method: 'POST', json: data }), review.approve ? 'Đã duyệt và kích hoạt' : 'Đã từ chối');
    if (ok !== undefined) {
      setReview(null);
      setComment('');
    }
  }

  async function createKey(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const { data, errors } = validate(CreateEndpointKeySchema, { name: new FormData(e.currentTarget).get('name') });
    setKeyErrors(errors);
    if (!data) return;
    const r = await act('key', () => api<{ apiKey: string; name: string }>(`${base}/keys`, { method: 'POST', json: data }), 'Đã tạo API key');
    if (r) {
      setKeyOpen(false);
      setNewKey({ apiKey: r.apiKey, name: r.name });
    }
  }

  async function saveSettings(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const fd = new FormData(e.currentTarget);
    const { data, errors } = validate(SettingsSchema, { rateLimitPerMinute: Number(fd.get('rateLimitPerMinute')), logPayloads: fd.get('logPayloads') === 'on' });
    setSettingsErr(errors);
    if (data) await act('settings', () => api(base, { method: 'PATCH', json: data }), 'Đã lưu cấu hình');
  }

  async function uploadBatch(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget;
    const file = new FormData(form).get('file');
    if (!(file instanceof File) || !file.size) return toast('error', 'Chọn tệp CSV đầu vào');
    if (!file.name.toLowerCase().endsWith('.csv')) return toast('error', 'Batch chỉ nhận tệp CSV');
    const body = new FormData();
    body.set('file', file);
    const r = await act('batch', () => api(`${base}/batch`, { method: 'POST', body }), 'Đã tạo job batch');
    if (r !== undefined) {
      form.reset();
      batches.reload();
    }
  }

  const series = metrics.data?.series ?? [];
  const latestDrift = metrics.data?.latestDrift;

  return (
    <>
      <PageHeader
        title={d.name}
        description={`${d.environment === 'PRODUCTION' ? 'Production' : 'Staging'} · slug ${d.slug} · tạo ${fmtDate(d.createdAt)}`}
        actions={
          can('deployment:write') && (
            <>
              {d.status === 'ACTIVE' ? (
                <Button variant="secondary" loading={busy === 'stop'} onClick={() => act('stop', () => api(`${base}/stop`, { method: 'POST' }), 'Đã dừng triển khai')}>
                  <Square className="h-4 w-4" aria-hidden />
                  Dừng
                </Button>
              ) : d.status === 'STOPPED' ? (
                <Button variant="secondary" loading={busy === 'start'} onClick={() => act('start', () => api(`${base}/start`, { method: 'POST' }), 'Đã chạy lại triển khai')}>
                  <Play className="h-4 w-4" aria-hidden />
                  Chạy lại
                </Button>
              ) : null}
              {canRollback && rollbackTargets.length > 0 && active && (
                <Button variant="secondary" onClick={() => setRollbackOpen(true)}>
                  <RotateCcw className="h-4 w-4" aria-hidden />
                  Rollback
                </Button>
              )}
            </>
          )
        }
      />

      <div className="space-y-6">
        <Card title="Trạng thái" actions={<StatusBadge status={d.status} />}>
          {active ? (
            <p className="text-sm">
              Đang phục vụ <strong>{active.modelVersion.registeredModel.name} v{active.modelVersion.version}</strong> ({ALGO_LABELS[active.modelVersion.algorithm] ?? active.modelVersion.algorithm}), revision #{active.revision}, kích hoạt {fmtDate(active.activatedAt)}.
            </p>
          ) : (
            <p className="text-sm text-subtle">Chưa có revision nào được kích hoạt.</p>
          )}
        </Card>

        {pending.length > 0 && (
          <Card title="Chờ phê duyệt">
            <ul className="divide-y divide-border">
              {pending.map((r) => {
                const self = r.requestedById === me?.id;
                return (
                  <li key={r.id} className="flex flex-wrap items-center gap-3 py-3 text-sm">
                    <StatusBadge status="PENDING_APPROVAL" />
                    <span className="flex-1">
                      Revision #{r.revision}: {r.modelVersion.registeredModel.name} v{r.modelVersion.version} · yêu cầu lúc {fmtDate(r.createdAt)}
                    </span>
                    {can('deployment:approve') ? (
                      self ? (
                        <span className="text-xs text-subtle">Bạn là người yêu cầu nên không thể tự duyệt (nguyên tắc 4 mắt).</span>
                      ) : (
                        <>
                          <Button size="sm" variant="secondary" onClick={() => setReview({ rev: r, approve: false })}>
                            Từ chối
                          </Button>
                          <Button size="sm" onClick={() => setReview({ rev: r, approve: true })}>
                            Duyệt
                          </Button>
                        </>
                      )
                    ) : (
                      <span className="text-xs text-subtle">Cần Owner/Admin duyệt.</span>
                    )}
                  </li>
                );
              })}
            </ul>
          </Card>
        )}

        {can('monitoring:read') && (
          <Card
            title="Lưu lượng và độ trễ"
            actions={
              <>
                <label htmlFor="hours" className="sr-only">
                  Khoảng thời gian
                </label>
                <Select id="hours" className="h-8 w-36" value={hours} onChange={(e) => setHours(Number(e.target.value))}>
                  <option value={24}>24 giờ</option>
                  <option value={72}>3 ngày</option>
                  <option value={168}>7 ngày</option>
                </Select>
              </>
            }
          >
            {metrics.loading && !metrics.data ? (
              <LoadingState rows={3} />
            ) : metrics.error ? (
              <ErrorState error={metrics.error} onRetry={metrics.reload} />
            ) : !series.length ? (
              <EmptyState title="Chưa có lượt dự đoán nào trong khoảng này" />
            ) : (
              <div className="grid gap-6 lg:grid-cols-2">
                <LineChart
                  title="Số yêu cầu và lỗi mỗi giờ"
                  series={[
                    { name: 'Yêu cầu', points: series.map((s) => ({ x: new Date(s.bucket).getTime(), y: s.requests })) },
                    { name: 'Lỗi', points: series.map((s) => ({ x: new Date(s.bucket).getTime(), y: s.errors })) },
                  ]}
                  yLabel="Yêu cầu"
                />
                <LineChart
                  title="Độ trễ (ms)"
                  series={[
                    { name: 'p50', points: series.map((s) => ({ x: new Date(s.bucket).getTime(), y: s.p50 })) },
                    { name: 'p95', points: series.map((s) => ({ x: new Date(s.bucket).getTime(), y: s.p95 })) },
                  ]}
                  yLabel="ms"
                  formatY={(v) => fmtNumber(v)}
                />
              </div>
            )}
            {latestDrift && (
              <div className="mt-6 space-y-2">
                <p className="flex items-center gap-2 text-sm">
                  {latestDrift.datasetDrift ? <StatusBadge status="WARNING" label="Có drift dữ liệu" /> : <StatusBadge status="HEALTHY" label="Không drift" />}
                  <span className="text-subtle">
                    Mẫu {fmtInt(latestDrift.sampleSize)} dòng · PSI lớn nhất {fmtNumber(latestDrift.maxPsi, 3)}
                  </span>
                </p>
                <BarChart
                  title="PSI theo đặc trưng (lần kiểm tra gần nhất)"
                  description="PSI ≥ 0,1: thay đổi vừa; ≥ 0,25: thay đổi lớn"
                  items={Object.entries(latestDrift.features)
                    .filter(([, f]) => f.psi != null)
                    .sort((a, b) => (b[1].psi ?? 0) - (a[1].psi ?? 0))
                    .slice(0, 12)
                    .map(([k, f]) => ({ label: k, value: f.psi ?? 0 }))}
                  valueLabel="PSI"
                  formatValue={(v) => fmtNumber(v, 3)}
                />
              </div>
            )}
          </Card>
        )}

        <div className="grid gap-6 lg:grid-cols-2">
          <Card title="Gọi endpoint REST">
            <div className="space-y-3">
              <pre className="overflow-x-auto rounded-md bg-muted p-3 font-mono text-xs">{curl}</pre>
              <div className="flex gap-2">
                <CopyButton text={curl} label="Chép lệnh" />
              </div>
              <p className="text-xs text-subtle">Đặt API key vào biến môi trường MF_API_KEY; không nhúng key vào mã nguồn. Tối đa 1.000 bản ghi mỗi yêu cầu, giới hạn {fmtInt(d.rateLimitPerMinute)} yêu cầu/phút cho mỗi key.</p>
            </div>
          </Card>

          <Card
            title="API key"
            actions={
              can('deployment:write') && (
                <Button size="sm" onClick={() => setKeyOpen(true)}>
                  <KeyRound className="h-4 w-4" aria-hidden />
                  Tạo key
                </Button>
              )
            }
          >
            {!d.apiKeys?.length ? (
              <EmptyState title="Chưa có API key" description="Tạo key để ứng dụng gọi endpoint." />
            ) : (
              <ul className="divide-y divide-border">
                {d.apiKeys.map((k) => (
                  <li key={k.id} className="flex flex-wrap items-center gap-3 py-2 text-sm">
                    <span className="flex-1">
                      <span className="font-medium">{k.name}</span>
                      <span className="ml-2 font-mono text-xs text-subtle">
                        mf_…{k.prefix.slice(0, 4)}…{k.last4}
                      </span>
                      <span className="block text-xs text-subtle">Dùng lần cuối: {fmtDate(k.lastUsedAt)}</span>
                    </span>
                    {can('deployment:write') && (
                      <Button size="sm" variant="ghost" loading={busy === `revoke-${k.id}`} onClick={() => act(`revoke-${k.id}`, () => api(`${base}/keys/${k.id}`, { method: 'DELETE' }), 'Đã thu hồi key')}>
                        Thu hồi
                      </Button>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </Card>
        </div>

        <Card title="Dự đoán theo lô (batch)">
          {can('deployment:write') && d.status === 'ACTIVE' && (
            <form onSubmit={uploadBatch} className="mb-4 flex flex-wrap items-end gap-3">
              <div className="min-w-[16rem] flex-1">
                <Field label="Tệp CSV đầu vào" hint="Các cột phải khớp chữ ký đầu vào của mô hình.">
                  {(p) => <Input {...p} name="file" type="file" accept=".csv" className="py-1.5" />}
                </Field>
              </div>
              <Button type="submit" loading={busy === 'batch'}>
                <Upload className="h-4 w-4" aria-hidden />
                Chạy batch
              </Button>
            </form>
          )}
          {!batches.data?.length ? (
            <p className="text-sm text-subtle">Chưa có job batch nào.</p>
          ) : (
            <Table head={['Tạo lúc', 'Trạng thái', 'Tiến độ', 'Số dòng', '']} caption="Job batch">
              {batches.data.map((b) => (
                <tr key={b.id}>
                  <Td className="whitespace-nowrap">{fmtDate(b.createdAt)}</Td>
                  <Td>
                    <StatusBadge status={b.status} />
                    {b.error && <p className="mt-1 text-xs text-danger">{b.error}</p>}
                  </Td>
                  <Td className="w-40">
                    <Progress value={b.progress} label={`Tiến độ batch ${fmtDate(b.createdAt)}`} />
                  </Td>
                  <Td className="tabular-nums">{fmtInt(b.rowCount)}</Td>
                  <Td>
                    {b.status === 'SUCCEEDED' && (
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={async () => {
                          try {
                            const r = await api<{ url: string }>(`${base}/batch/${b.id}/download`);
                            window.location.assign(r.url);
                          } catch (e) {
                            toast('error', errMsg(e));
                          }
                        }}
                      >
                        Tải kết quả
                      </Button>
                    )}
                  </Td>
                </tr>
              ))}
            </Table>
          )}
        </Card>

        {can('deployment:write') && (
          <Card title="Cấu hình">
            <form onSubmit={saveSettings} noValidate className="grid gap-4 sm:grid-cols-2">
              <Field label="Giới hạn yêu cầu mỗi phút" error={settingsErr.rateLimitPerMinute}>
                {(p) => <Input {...p} name="rateLimitPerMinute" type="number" min={1} max={100000} defaultValue={d.rateLimitPerMinute} />}
              </Field>
              <label className="flex items-start gap-2 self-end pb-2 text-sm">
                <input type="checkbox" name="logPayloads" className="mt-1" defaultChecked={d.logPayloads} />
                <span>Lưu payload dự đoán (đã che bí mật)</span>
              </label>
              <div>
                <Button type="submit" loading={busy === 'settings'}>
                  Lưu
                </Button>
              </div>
            </form>
          </Card>
        )}

        <Card title="Lịch sử revision">
          <Table head={['#', 'Mô hình', 'Trạng thái', 'Ghi chú duyệt', 'Tạo lúc', 'Kích hoạt']} caption="Revision của triển khai">
            {d.revisions.map((r) => (
              <tr key={r.id}>
                <Td className="font-medium">#{r.revision}</Td>
                <Td>
                  {r.modelVersion.registeredModel.name} v{r.modelVersion.version}
                </Td>
                <Td>
                  <StatusBadge status={r.status} />
                </Td>
                <Td className="max-w-xs truncate text-subtle">{r.reviewComment ?? '—'}</Td>
                <Td className="whitespace-nowrap">{fmtDate(r.createdAt)}</Td>
                <Td className="whitespace-nowrap">{fmtDate(r.activatedAt)}</Td>
              </tr>
            ))}
          </Table>
        </Card>
      </div>

      <Modal
        open={review !== null}
        onClose={() => setReview(null)}
        title={review?.approve ? 'Duyệt triển khai' : 'Từ chối triển khai'}
        footer={
          <>
            <Button variant="secondary" onClick={() => setReview(null)}>
              Huỷ
            </Button>
            <Button variant={review?.approve ? 'primary' : 'danger'} loading={busy === 'review'} onClick={submitReview}>
              {review?.approve ? 'Duyệt và kích hoạt' : 'Từ chối'}
            </Button>
          </>
        }
      >
        {review && (
          <div className="space-y-3 text-sm">
            <p>
              Revision #{review.rev.revision}: {review.rev.modelVersion.registeredModel.name} v{review.rev.modelVersion.version} trên <strong>{d.environment === 'PRODUCTION' ? 'Production' : 'Staging'}</strong>.
            </p>
            {review.rev.modelVersion.metrics && (
              <div className="flex flex-wrap gap-2">
                {Object.entries(review.rev.modelVersion.metrics)
                  .filter(([, v]) => typeof v === 'number')
                  .slice(0, 6)
                  .map(([k, v]) => (
                    <Badge key={k}>
                      {k}: {fmtNumber(v, 4)}
                    </Badge>
                  ))}
              </div>
            )}
            <Field label="Ghi chú (tuỳ chọn)">{(p) => <Textarea {...p} rows={3} maxLength={2000} value={comment} onChange={(e) => setComment(e.target.value)} />}</Field>
          </div>
        )}
      </Modal>

      <Modal open={keyOpen} onClose={() => setKeyOpen(false)} title="Tạo API key">
        <form onSubmit={createKey} noValidate className="space-y-4">
          <Field label="Tên gợi nhớ" error={keyErrors.name}>
            {(p) => <Input {...p} name="name" maxLength={80} placeholder="crm-backend" />}
          </Field>
          <Button type="submit" loading={busy === 'key'}>
            Tạo
          </Button>
        </form>
      </Modal>

      <Modal open={newKey !== null} onClose={() => setNewKey(null)} title="API key mới" footer={<Button onClick={() => setNewKey(null)}>Tôi đã lưu key</Button>}>
        {newKey && (
          <div className="space-y-3 text-sm">
            <p className="flex items-start gap-2 rounded-md border border-[color:var(--status-warning)] p-3">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-warning" aria-hidden />
              Key chỉ hiển thị một lần này. Hãy lưu vào trình quản lý bí mật; hệ thống chỉ giữ bản băm và không thể khôi phục.
            </p>
            <label htmlFor="new-key" className="sr-only">
              API key
            </label>
            <Input id="new-key" readOnly value={newKey.apiKey} className="font-mono text-xs" onFocus={(e) => e.currentTarget.select()} />
            <CopyButton text={newKey.apiKey} label="Chép key" />
          </div>
        )}
      </Modal>

      <Modal open={rollbackOpen} onClose={() => setRollbackOpen(false)} title="Rollback triển khai">
        <form
          className="space-y-4"
          onSubmit={async (e) => {
            e.preventDefault();
            const to = new FormData(e.currentTarget).get('to') as string;
            const r = await act('rollback', () => api(`${base}/rollback`, { method: 'POST', json: to ? { toRevisionId: to } : {} }), 'Đã rollback');
            if (r !== undefined) setRollbackOpen(false);
          }}
        >
          <Field label="Quay về revision">
            {(p) => (
              <Select {...p} name="to">
                {rollbackTargets.map((r) => (
                  <option key={r.id} value={r.id}>
                    #{r.revision} · {r.modelVersion.registeredModel.name} v{r.modelVersion.version}
                  </option>
                ))}
              </Select>
            )}
          </Field>
          <p className="text-xs text-subtle">Revision hiện tại sẽ được đánh dấu “Đã rollback”. Thao tác được ghi vào nhật ký audit.</p>
          <Button type="submit" variant="danger" loading={busy === 'rollback'}>
            Xác nhận rollback
          </Button>
        </form>
      </Modal>
    </>
  );
}
