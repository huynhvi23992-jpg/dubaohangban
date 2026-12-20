'use client';

import { Download, RefreshCw, Trash2 } from 'lucide-react';
import { useParams, useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';
import { BarChart, Heatmap, Histogram } from '@/components/charts';
import { UploadDatasetForm } from '@/components/dataset-forms';
import { useToast } from '@/components/toast';
import { Button, Card, EmptyState, ErrorState, LoadingState, Modal, PageHeader, Select, Stat, StatusBadge, Table, Td } from '@/components/ui';
import { api } from '@/lib/api';
import { fmtBytes, fmtDate, fmtInt, fmtNumber, fmtPct } from '@/lib/format';
import { errMsg } from '@/lib/forms';
import { useSession, useWsApi } from '@/lib/hooks';
import { useCan } from '@/lib/perm';
import type { Dataset, ProfileResponse } from '@/lib/types';

const SEVERITY: Record<string, string> = { critical: 'CRITICAL', warning: 'WARNING', info: 'INFO' };

export default function DatasetDetailPage() {
  const { id } = useParams<{ id: string }>();
  const router = useRouter();
  const toast = useToast();
  const can = useCan();
  const { workspaceId } = useSession();
  const ds = useWsApi<Dataset>(`/datasets/${id}`, [id]);
  const [versionId, setVersionId] = useState<string | null>(null);
  const vid = versionId ?? ds.data?.versions[0]?.id ?? null;
  const profile = useWsApi<ProfileResponse>(vid ? `/datasets/versions/${vid}/profile` : null, [vid]);
  const [column, setColumn] = useState<string>('');
  const [uploadOpen, setUploadOpen] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);

  // Poll while profiling is in progress.
  const running = profile.data && ['PENDING', 'QUEUED', 'RUNNING'].includes(profile.data.status);
  useEffect(() => {
    if (!running) return;
    const t = setInterval(profile.reload, 3000);
    return () => clearInterval(t);
  }, [running, profile.reload]);

  if (ds.loading && !ds.data) return <LoadingState rows={5} />;
  if (ds.error) return <ErrorState error={ds.error} onRetry={ds.reload} />;
  if (!ds.data) return null;
  const d = ds.data;
  const prof = profile.data?.profile ?? null;
  const col = prof?.columns.find((c) => c.name === column) ?? prof?.columns.find((c) => c.histogram?.counts.length) ?? prof?.columns[0];

  async function act(fn: () => Promise<unknown>, ok: string) {
    try {
      await fn();
      toast('success', ok);
    } catch (e) {
      toast('error', errMsg(e));
    }
  }

  const base = `/workspaces/${workspaceId}/datasets`;

  return (
    <>
      <PageHeader
        title={d.name}
        description={d.description ?? `Nguồn: ${d.sourceKind} · tạo ${fmtDate(d.createdAt)}`}
        actions={
          can('dataset:write') && (
            <>
              {d.sourceKind === 'UPLOAD' && (
                <Button variant="secondary" onClick={() => setUploadOpen(true)}>
                  Tải phiên bản mới
                </Button>
              )}
              {vid && (
                <Button
                  variant="secondary"
                  onClick={() =>
                    act(async () => {
                      const r = await api<{ url: string }>(`${base}/versions/${vid}/download`);
                      window.location.assign(r.url);
                    }, 'Đang tải xuống')
                  }
                >
                  <Download className="h-4 w-4" aria-hidden />
                  Tải xuống
                </Button>
              )}
              <Button variant="danger" onClick={() => setConfirmDelete(true)}>
                <Trash2 className="h-4 w-4" aria-hidden />
                Xoá
              </Button>
            </>
          )
        }
      />

      <div className="space-y-6">
        <Card title="Phiên bản">
          <Table head={['Phiên bản', 'Định dạng', 'Dòng × cột', 'Dung lượng', 'SHA-256', 'Phân tích', 'Tạo lúc']} caption="Các phiên bản dữ liệu">
            {d.versions.map((v) => (
              <tr key={v.id} className={v.id === vid ? 'bg-primary/5' : undefined}>
                <Td>
                  <button className="font-medium text-primary hover:underline" onClick={() => setVersionId(v.id)} aria-pressed={v.id === vid}>
                    v{v.version}
                  </button>
                </Td>
                <Td>{v.format}</Td>
                <Td className="tabular-nums">{v.rowCount != null ? `${fmtInt(v.rowCount)} × ${v.columnCount}` : '—'}</Td>
                <Td className="tabular-nums">{fmtBytes(v.sizeBytes)}</Td>
                <Td className="font-mono text-xs">
                  <span title={v.sha256 ?? undefined}>{v.sha256 ? `${v.sha256.slice(0, 12)}…` : '—'}</span>
                </Td>
                <Td>
                  <StatusBadge status={v.profileStatus} />
                </Td>
                <Td className="whitespace-nowrap text-subtle">{fmtDate(v.createdAt)}</Td>
              </tr>
            ))}
          </Table>
        </Card>

        {profile.loading && !profile.data ? (
          <LoadingState rows={4} />
        ) : profile.error ? (
          <ErrorState error={profile.error} onRetry={profile.reload} />
        ) : profile.data && !prof ? (
          <Card title="Phân tích dữ liệu">
            {profile.data.status === 'FAILED' ? (
              <div className="space-y-3">
                <p className="text-sm text-danger">{profile.data.error ?? 'Phân tích thất bại'}</p>
                {can('dataset:write') && (
                  <Button variant="secondary" onClick={() => act(() => api(`${base}/versions/${vid}/profile`, { method: 'POST', json: {} }), 'Đã yêu cầu phân tích lại').then(profile.reload)}>
                    <RefreshCw className="h-4 w-4" aria-hidden />
                    Phân tích lại
                  </Button>
                )}
              </div>
            ) : (
              <LoadingState label="Đang phân tích dữ liệu…" rows={3} />
            )}
          </Card>
        ) : prof ? (
          <>
            <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
              <Stat label="Số dòng" value={fmtInt(prof.rowCount)} />
              <Stat label="Số cột" value={fmtInt(prof.columnCount)} />
              <Stat label="Dòng trùng lặp" value={fmtInt(prof.duplicateRows)} hint={prof.rowCount ? fmtPct(prof.duplicateRows / prof.rowCount) : undefined} />
              <Stat label="Điểm chất lượng" value={`${fmtNumber(prof.qualityScore, 0)}/100`} hint={fmtBytes(prof.memoryBytes) + ' trong bộ nhớ'} />
            </div>

            {prof.warnings.length > 0 && (
              <Card title={`Cảnh báo chất lượng (${prof.warnings.length})`}>
                <ul className="space-y-2">
                  {prof.warnings.map((w, i) => (
                    <li key={i} className="flex items-start gap-3 text-sm">
                      <StatusBadge status={SEVERITY[w.severity] ?? 'INFO'} />
                      <span>{w.message}</span>
                    </li>
                  ))}
                </ul>
              </Card>
            )}

            {prof.recommendations.length > 0 && (
              <Card title="Đề xuất tiền xử lý">
                <ul className="list-disc space-y-1 pl-5 text-sm">
                  {prof.recommendations.map((r) => (
                    <li key={r.step}>{r.detail}</li>
                  ))}
                </ul>
              </Card>
            )}

            <Card title="Các cột">
              <Table head={['Tên', 'Kiểu', 'Thiếu', 'Giá trị khác nhau', 'Min', 'Trung vị', 'Max']} caption="Thống kê từng cột">
                {prof.columns.map((c) => (
                  <tr key={c.name}>
                    <Td>
                      <button className="font-medium text-primary hover:underline" onClick={() => setColumn(c.name)}>
                        {c.name}
                      </button>
                    </Td>
                    <Td>
                      {c.semanticType} <span className="text-xs text-subtle">({c.dtype})</span>
                    </Td>
                    <Td className="tabular-nums">{fmtPct(c.missingPct)}</Td>
                    <Td className="tabular-nums">{fmtInt(c.unique)}</Td>
                    <Td className="tabular-nums">{fmtNumber(c.min, 2)}</Td>
                    <Td className="tabular-nums">{fmtNumber(c.median, 2)}</Td>
                    <Td className="tabular-nums">{fmtNumber(c.max, 2)}</Td>
                  </tr>
                ))}
              </Table>
            </Card>

            <div className="grid gap-6 lg:grid-cols-2">
              <Card
                title="Phân phối cột"
                actions={
                  <>
                    <label htmlFor="col-pick" className="sr-only">
                      Chọn cột
                    </label>
                    <Select id="col-pick" className="h-8 w-48" value={col?.name ?? ''} onChange={(e) => setColumn(e.target.value)}>
                      {prof.columns.map((c) => (
                        <option key={c.name} value={c.name}>
                          {c.name}
                        </option>
                      ))}
                    </Select>
                  </>
                }
              >
                {col?.histogram && col.histogram.counts.length ? (
                  <Histogram title={`Histogram: ${col.name}`} edges={col.histogram.edges} counts={col.histogram.counts} />
                ) : col?.topValues?.length ? (
                  <BarChart title={`Giá trị phổ biến: ${col.name}`} items={col.topValues.slice(0, 12).map((t) => ({ label: t.value, value: t.count }))} valueLabel="Số dòng" formatValue={(v) => fmtInt(v)} />
                ) : (
                  <EmptyState title="Không có biểu đồ cho cột này" />
                )}
              </Card>
              {prof.correlations.columns.length > 1 && (
                <Card>
                  <Heatmap
                    title="Tương quan giữa các cột số"
                    description="Hệ số Pearson, −1 đến 1"
                    rows={prof.correlations.columns}
                    cols={prof.correlations.columns}
                    matrix={prof.correlations.matrix}
                    mode="diverging"
                    rowLabel="Cột"
                    colLabel="Cột"
                  />
                </Card>
              )}
            </div>
          </>
        ) : null}
      </div>

      <Modal open={uploadOpen} onClose={() => setUploadOpen(false)} title="Tải phiên bản mới">
        {uploadOpen && (
          <UploadDatasetForm
            datasetId={d.id}
            defaultName={d.name}
            onDone={(r) => {
              setUploadOpen(false);
              setVersionId(r.versionId);
              toast('success', `Đã tạo phiên bản v${r.version}`);
              ds.reload();
            }}
          />
        )}
      </Modal>
      <Modal
        open={confirmDelete}
        onClose={() => setConfirmDelete(false)}
        title="Xoá bộ dữ liệu?"
        footer={
          <>
            <Button variant="secondary" onClick={() => setConfirmDelete(false)}>
              Huỷ
            </Button>
            <Button
              variant="danger"
              onClick={() =>
                act(async () => {
                  await api(`${base}/${d.id}`, { method: 'DELETE' });
                  router.replace('/datasets');
                }, 'Đã xoá bộ dữ liệu')
              }
            >
              Xoá
            </Button>
          </>
        }
      >
        <p className="text-sm">Bộ dữ liệu “{d.name}” sẽ bị ẩn khỏi workspace. Các mô hình đã huấn luyện vẫn giữ nguyên.</p>
      </Modal>
    </>
  );
}
