'use client';

import { BarChart3, Code2, Pencil, Play, RefreshCw } from 'lucide-react';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { useState } from 'react';
import { ModelSpecSchema } from '@modelforge/shared';
import { CodeViewer } from '@/components/code-viewer';
import { useToast } from '@/components/toast';
import { Badge, Button, Card, EmptyState, ErrorState, LoadingState, Modal, PageHeader, StatusBadge, Table, Td, Textarea } from '@/components/ui';
import { api } from '@/lib/api';
import { ALGO_LABELS, fmtDate, fmtInt, PROBLEM_LABELS } from '@/lib/format';
import { errMsg } from '@/lib/forms';
import { useSession, useWsApi } from '@/lib/hooks';
import { useCan } from '@/lib/perm';
import type { Plan, Project } from '@/lib/types';

interface Spec {
  problemType: string;
  objective: string;
  target: string | null;
  features: string[];
  excludeColumns: string[];
  candidates: { algorithm: string; params?: Record<string, unknown> }[];
  tuning: { strategy: string; maxTrials: number; cvFolds: number };
  split: { strategy: string; testSize: number; validationSize: number; seed: number };
  preprocessing: Record<string, unknown>;
  metrics: { primary: string; additional: string[] };
  rationale: string;
}

function sourceLabel(s: string) {
  if (s === 'heuristic') return 'Heuristic nội bộ';
  if (s === 'user_edit') return 'Người dùng chỉnh sửa';
  if (s.startsWith('ai:')) return `AI · ${s.split(':').slice(1).join(' · ')}`;
  return s;
}

function PlanView({ plan }: { plan: Plan }) {
  const spec = plan.spec as unknown as Spec;
  return (
    <div className="space-y-4 text-sm">
      <div className="flex flex-wrap gap-2">
        <Badge>Kế hoạch v{plan.version}</Badge>
        <Badge>{sourceLabel(plan.source)}</Badge>
        <Badge>{PROBLEM_LABELS[spec.problemType] ?? spec.problemType}</Badge>
        {plan.promptTokens != null && <Badge>{fmtInt((plan.promptTokens ?? 0) + (plan.completionTokens ?? 0))} token</Badge>}
      </div>
      {plan.warnings.length > 0 && (
        <ul className="space-y-1 rounded-md border border-[color:var(--status-warning)] p-3" aria-label="Cảnh báo kế hoạch">
          {plan.warnings.map((w, i) => (
            <li key={i} className="flex gap-2">
              <StatusBadge status="WARNING" label="Lưu ý" />
              <span>{w}</span>
            </li>
          ))}
        </ul>
      )}
      <dl className="grid gap-x-6 gap-y-3 sm:grid-cols-2 lg:grid-cols-3">
        <div>
          <dt className="text-subtle">Biến mục tiêu</dt>
          <dd className="font-medium">{spec.target ?? '— (không giám sát)'}</dd>
        </div>
        <div>
          <dt className="text-subtle">Đặc trưng</dt>
          <dd className="font-medium">{spec.features.length ? `${spec.features.length} cột được chọn` : 'Tự động (mọi cột hợp lệ)'}</dd>
        </div>
        <div>
          <dt className="text-subtle">Loại trừ</dt>
          <dd className="font-medium">{spec.excludeColumns.length ? spec.excludeColumns.join(', ') : '—'}</dd>
        </div>
        <div>
          <dt className="text-subtle">Chỉ số chính</dt>
          <dd className="font-medium">
            {spec.metrics.primary}
            {spec.metrics.additional.length > 0 && <span className="text-subtle"> (+ {spec.metrics.additional.join(', ')})</span>}
          </dd>
        </div>
        <div>
          <dt className="text-subtle">Chia dữ liệu</dt>
          <dd className="font-medium">
            {spec.split.strategy} · test {Math.round(spec.split.testSize * 100)}% · val {Math.round(spec.split.validationSize * 100)}% · seed {spec.split.seed}
          </dd>
        </div>
        <div>
          <dt className="text-subtle">Tinh chỉnh</dt>
          <dd className="font-medium">
            {spec.tuning.strategy} · {spec.tuning.maxTrials} lượt · {spec.tuning.cvFolds}-fold CV
          </dd>
        </div>
      </dl>
      <div>
        <p className="mb-1 text-subtle">Thuật toán ứng viên</p>
        <div className="flex flex-wrap gap-2">
          {spec.candidates.map((c, i) => (
            <Badge key={i}>{ALGO_LABELS[c.algorithm] ?? c.algorithm}</Badge>
          ))}
        </div>
      </div>
      <div>
        <p className="mb-1 text-subtle">Tiền xử lý</p>
        <p className="font-mono text-xs">
          {Object.entries(spec.preprocessing)
            .map(([k, v]) => `${k}=${String(v)}`)
            .join(' · ')}
        </p>
      </div>
      {spec.rationale && (
        <div>
          <p className="mb-1 text-subtle">Lý do lựa chọn</p>
          <p className="whitespace-pre-wrap rounded-md bg-muted p-3">{spec.rationale}</p>
        </div>
      )}
    </div>
  );
}

export default function ProjectDetailPage() {
  const { id } = useParams<{ id: string }>();
  const router = useRouter();
  const toast = useToast();
  const can = useCan();
  const { workspaceId } = useSession();
  const { data: p, error, loading, reload } = useWsApi<Project>(`/projects/${id}`, [id], 5_000);
  const [editOpen, setEditOpen] = useState(false);
  const [draft, setDraft] = useState('');
  const [draftErrors, setDraftErrors] = useState<string[]>([]);
  const [code, setCode] = useState<Record<string, string> | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  if (loading && !p) return <LoadingState rows={5} />;
  if (error) return <ErrorState error={error} onRetry={reload} />;
  if (!p) return null;
  const plan = p.plans[0];
  const base = `/workspaces/${workspaceId}/projects/${p.id}`;

  async function run<T>(key: string, fn: () => Promise<T>, ok?: string) {
    setBusy(key);
    try {
      const r = await fn();
      if (ok) toast('success', ok);
      return r;
    } catch (e) {
      toast('error', errMsg(e));
    } finally {
      setBusy(null);
    }
  }

  function openEditor() {
    setDraft(JSON.stringify(plan.spec, null, 2));
    setDraftErrors([]);
    setEditOpen(true);
  }

  async function savePlan() {
    let parsed: unknown;
    try {
      parsed = JSON.parse(draft);
    } catch {
      return setDraftErrors(['JSON không hợp lệ']);
    }
    const r = ModelSpecSchema.safeParse(parsed);
    if (!r.success) return setDraftErrors(r.error.issues.map((i) => `${i.path.join('.') || '(gốc)'}: ${i.message}`));
    const saved = await run('save', () => api(`${base}/plan`, { method: 'PUT', json: { spec: r.data } }), 'Đã lưu kế hoạch mới');
    if (saved) {
      setEditOpen(false);
      reload();
    }
  }

  return (
    <>
      <PageHeader
        title={p.name}
        description={`${p.datasetVersion.dataset.name} v${p.datasetVersion.version} · ${fmtInt(p.datasetVersion.rowCount)} dòng · tạo lúc ${fmtDate(p.updatedAt)}`}
        actions={
          <>
            <Link href={`/projects/${p.id}/compare`} className="inline-flex h-10 items-center gap-2 rounded-md border border-border bg-surface px-4 text-sm font-medium hover:bg-muted">
              <BarChart3 className="h-4 w-4" aria-hidden />
              So sánh mô hình
            </Link>
            {plan && can('training:run') && (
              <Button
                loading={busy === 'train'}
                disabled={p.status === 'PLANNING' || p.status === 'TRAINING'}
                onClick={async () => {
                  const r = await run('train', () => api<{ id: string }>(`/workspaces/${workspaceId}/projects/${p.id}/runs`, { method: 'POST', json: { planId: plan.id } }), 'Đã đưa vào hàng đợi huấn luyện');
                  if (r) router.push(`/runs/${r.id}`);
                }}
              >
                <Play className="h-4 w-4" aria-hidden />
                Bắt đầu huấn luyện
              </Button>
            )}
          </>
        }
      />

      <div className="space-y-6">
        <Card title="Mô tả" actions={<StatusBadge status={p.status} />}>
          <p className="whitespace-pre-wrap text-sm">{p.prompt}</p>
        </Card>

        <Card
          title="Kế hoạch huấn luyện"
          actions={
            plan && (
              <>
                <Button size="sm" variant="secondary" loading={busy === 'code'} onClick={async () => setCode((await run('code', () => api<Record<string, string>>(`${base}/plans/${plan.id}/code-preview`))) ?? null)}>
                  <Code2 className="h-4 w-4" aria-hidden />
                  Xem mã
                </Button>
                {can('project:write') && (
                  <>
                    <Button size="sm" variant="secondary" onClick={openEditor}>
                      <Pencil className="h-4 w-4" aria-hidden />
                      Sửa
                    </Button>
                    <Button size="sm" variant="secondary" loading={busy === 'replan'} disabled={p.status === 'PLANNING'} onClick={() => run('replan', () => api(`${base}/replan`, { method: 'POST' }), 'Đang lập lại kế hoạch').then(reload)}>
                      <RefreshCw className="h-4 w-4" aria-hidden />
                      Lập lại
                    </Button>
                  </>
                )}
              </>
            )
          }
        >
          {p.status === 'PLANNING' && !plan ? (
            <LoadingState label="Đang phân tích dữ liệu và lập kế hoạch…" rows={3} />
          ) : p.status === 'FAILED' && !plan ? (
            <EmptyState title="Không lập được kế hoạch" description="Phân tích dữ liệu thất bại. Kiểm tra lại bộ dữ liệu rồi lập lại kế hoạch." />
          ) : plan ? (
            <PlanView plan={plan} />
          ) : (
            <EmptyState title="Chưa có kế hoạch" />
          )}
          {p.plans.length > 1 && <p className="mt-4 text-xs text-subtle">Có {p.plans.length} phiên bản kế hoạch; đang hiển thị phiên bản mới nhất.</p>}
        </Card>

        <Card title="Các lần huấn luyện">
          {!p.runs.length ? (
            <EmptyState title="Chưa huấn luyện lần nào" />
          ) : (
            <Table head={['Bắt đầu', 'Trạng thái', 'Tiến độ', 'Kết thúc', '']} caption="Lần huấn luyện">
              {p.runs.map((r) => (
                <tr key={r.id}>
                  <Td className="whitespace-nowrap">{fmtDate(r.createdAt)}</Td>
                  <Td>
                    <StatusBadge status={r.status} />
                  </Td>
                  <Td className="tabular-nums">{Math.round(r.progress * 100)}%</Td>
                  <Td className="whitespace-nowrap">{fmtDate(r.finishedAt)}</Td>
                  <Td>
                    <Link href={`/runs/${r.id}`} className="text-primary hover:underline">
                      Chi tiết
                    </Link>
                  </Td>
                </tr>
              ))}
            </Table>
          )}
        </Card>
      </div>

      <Modal
        open={editOpen}
        onClose={() => setEditOpen(false)}
        title="Sửa kế hoạch (ModelSpec)"
        footer={
          <>
            <Button variant="secondary" onClick={() => setEditOpen(false)}>
              Huỷ
            </Button>
            <Button loading={busy === 'save'} onClick={savePlan}>
              Lưu thành phiên bản mới
            </Button>
          </>
        }
      >
        <p className="mb-2 text-xs text-subtle">Chỉ được chọn thuật toán, tham số và cột trong danh sách cho phép. Máy chủ kiểm tra lại và có thể điều chỉnh để tránh rò rỉ dữ liệu.</p>
        <label htmlFor="spec-json" className="sr-only">
          ModelSpec JSON
        </label>
        <Textarea id="spec-json" value={draft} onChange={(e) => setDraft(e.target.value)} rows={18} className="font-mono text-xs" aria-invalid={draftErrors.length ? true : undefined} spellCheck={false} />
        {draftErrors.length > 0 && (
          <ul role="alert" className="mt-2 list-disc space-y-0.5 pl-5 text-xs text-danger">
            {draftErrors.slice(0, 10).map((e, i) => (
              <li key={i}>{e}</li>
            ))}
          </ul>
        )}
      </Modal>

      <Modal open={code !== null} onClose={() => setCode(null)} title="Mã được sinh từ kế hoạch">
        {code && <CodeViewer files={code} />}
      </Modal>
    </>
  );
}
