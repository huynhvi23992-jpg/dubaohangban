'use client';

import { BarChart3, FileCode2, Square } from 'lucide-react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useEffect, useRef, useState } from 'react';
import { CodeViewer } from '@/components/code-viewer';
import { LineChart } from '@/components/charts';
import { useToast } from '@/components/toast';
import { Button, Card, EmptyState, ErrorState, LoadingState, Modal, PageHeader, Progress, StatusBadge, Table, Td } from '@/components/ui';
import { api, streamEvents } from '@/lib/api';
import { ALGO_LABELS, fmtBytes, fmtDate, fmtMetric, fmtNumber } from '@/lib/format';
import { errMsg } from '@/lib/forms';
import { useSession, useWsApi } from '@/lib/hooks';
import { useCan } from '@/lib/perm';
import type { Artifact, Run } from '@/lib/types';

interface LogLine {
  at: number;
  message: string;
  progress?: number;
  kind?: string;
}

const TERMINAL = ['SUCCEEDED', 'FAILED', 'CANCELLED'];

export default function RunPage() {
  const { id } = useParams<{ id: string }>();
  const { workspaceId } = useSession();
  const can = useCan();
  const toast = useToast();
  const run = useWsApi<Run>(`/runs/${id}`, [id]);
  const [log, setLog] = useState<LogLine[]>([]);
  const [live, setLive] = useState<{ progress: number; message: string } | null>(null);
  const [trials, setTrials] = useState<{ x: number; y: number | null }[]>([]);
  const [streamError, setStreamError] = useState<string | null>(null);
  const [cancelling, setCancelling] = useState(false);
  const [artifact, setArtifact] = useState<Record<string, string> | null>(null);
  const done = run.data ? TERMINAL.includes(run.data.status) : false;
  const artifacts = useWsApi<Artifact[]>(done && run.data?.status === 'SUCCEEDED' ? `/runs/${id}/artifacts` : null, [id, done]);
  const logRef = useRef<HTMLOListElement>(null);
  const primary = (run.data?.plan.spec as { metrics?: { primary?: string } } | undefined)?.metrics?.primary;

  // Live progress over SSE; reconnects with backoff until the run is finished.
  useEffect(() => {
    if (!workspaceId || done || !run.data) return;
    const ctrl = new AbortController();
    let attempt = 0;
    let trial = 0;
    const connect = async () => {
      while (!ctrl.signal.aborted) {
        try {
          await streamEvents(
            `/workspaces/${workspaceId}/runs/${id}/events`,
            (type, data) => {
              attempt = 0;
              setStreamError(null);
              const d = (data ?? {}) as Record<string, unknown>;
              if (type === 'progress') {
                const progress = typeof d.progress === 'number' ? d.progress : undefined;
                const message = d.type === 'succeeded' ? 'Hoàn tất' : String(d.message ?? d.type ?? '');
                if (progress != null) setLive({ progress, message });
                if (message) setLog((l) => [...l.slice(-300), { at: Date.now(), message, progress, kind: String(d.type ?? '') }]);
                if (d.type === 'candidate_finished' && primary) {
                  const m = (d.candidate as { metrics?: Record<string, number> } | undefined)?.metrics?.[primary];
                  trial += 1;
                  const n = trial;
                  setTrials((t) => [...t, { x: n, y: typeof m === 'number' ? m : null }]);
                }
              } else if (type === 'status') {
                run.reload();
              }
            },
            ctrl.signal,
          );
          run.reload();
          return;
        } catch {
          if (ctrl.signal.aborted) return;
          attempt += 1;
          setStreamError('Mất kết nối luồng cập nhật, đang thử lại…');
          await new Promise((r) => setTimeout(r, Math.min(15_000, 1000 * 2 ** attempt)));
        }
      }
    };
    connect();
    // Fallback poll in case the stream is buffered by a proxy.
    const poll = setInterval(run.reload, 10_000);
    return () => {
      ctrl.abort();
      clearInterval(poll);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workspaceId, id, done, Boolean(run.data), primary]);

  useEffect(() => {
    // Scroll only the log box, never the page.
    const el = logRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [log.length]);

  if (run.loading && !run.data) return <LoadingState rows={5} />;
  if (run.error) return <ErrorState error={run.error} onRetry={run.reload} />;
  if (!run.data) return null;
  const r = run.data;
  const progress = done ? (r.status === 'SUCCEEDED' ? 1 : r.progress) : (live?.progress ?? r.progress);
  const message = done ? (r.error ?? r.message ?? '') : (live?.message ?? r.message ?? 'Đang chờ trong hàng đợi…');
  const candidates = r.candidates ?? [];

  async function cancel() {
    setCancelling(true);
    try {
      await api(`/workspaces/${workspaceId}/runs/${id}/cancel`, { method: 'POST' });
      toast('success', 'Đã huỷ lần huấn luyện');
      run.reload();
    } catch (e) {
      toast('error', errMsg(e));
    } finally {
      setCancelling(false);
    }
  }

  async function openArtifact(a: Artifact) {
    try {
      const res = await api<{ name: string; content?: string; url?: string }>(`/workspaces/${workspaceId}/runs/${id}/artifacts/${a.id}`);
      if (res.url) window.location.assign(res.url);
      else setArtifact({ [res.name]: res.content ?? '' });
    } catch (e) {
      toast('error', errMsg(e));
    }
  }

  return (
    <>
      <PageHeader
        title={`Huấn luyện: ${r.project.name}`}
        description={`Kế hoạch v${r.plan.version} · seed ${r.seed} · tạo ${fmtDate(r.createdAt)}`}
        actions={
          <>
            <Link href={`/projects/${r.project.id}`} className="inline-flex h-10 items-center rounded-md border border-border bg-surface px-4 text-sm font-medium hover:bg-muted">
              Về dự án
            </Link>
            {r.status === 'SUCCEEDED' && (
              <Link href={`/projects/${r.project.id}/compare`} className="inline-flex h-10 items-center gap-2 rounded-md bg-primary px-4 text-sm font-medium text-primary-fg hover:bg-primary/90">
                <BarChart3 className="h-4 w-4" aria-hidden />
                Xem so sánh
              </Link>
            )}
            {!done && can('training:run') && (
              <Button variant="danger" loading={cancelling} onClick={cancel}>
                <Square className="h-4 w-4" aria-hidden />
                Huỷ
              </Button>
            )}
          </>
        }
      />

      <div className="space-y-6">
        <Card title="Tiến độ" actions={<StatusBadge status={r.status} />}>
          <div className="space-y-2">
            <Progress value={progress} label="Tiến độ huấn luyện" />
            <div className="flex justify-between gap-4 text-sm">
              <p aria-live="polite" className={r.status === 'FAILED' ? 'text-danger' : undefined}>
                {message}
              </p>
              <span className="tabular-nums text-subtle">{Math.round(progress * 100)}%</span>
            </div>
            {streamError && !done && (
              <p role="status" className="text-xs text-warning">
                {streamError}
              </p>
            )}
          </div>
        </Card>

        {trials.length > 1 && primary && (
          <Card>
            <LineChart title={`${primary} theo từng ứng viên`} description="Cập nhật trực tiếp trong lúc huấn luyện" series={[{ name: primary, points: trials }]} yLabel={primary} formatX={(x) => `#${x}`} formatY={(y) => fmtMetric(y)} />
          </Card>
        )}

        <Card title="Nhật ký">
          {log.length === 0 ? (
            <p className="text-sm text-subtle">{done ? 'Lần huấn luyện đã kết thúc; nhật ký trực tiếp chỉ có khi đang chạy.' : 'Đang chờ sự kiện…'}</p>
          ) : (
            <ol ref={logRef} className="max-h-72 space-y-1 overflow-y-auto font-mono text-xs" aria-label="Nhật ký huấn luyện">
              {log.map((l, i) => (
                <li key={i} className="flex gap-3">
                  <span className="shrink-0 text-subtle">{new Date(l.at).toLocaleTimeString('vi-VN')}</span>
                  {l.progress != null && <span className="w-10 shrink-0 text-right tabular-nums text-subtle">{Math.round(l.progress * 100)}%</span>}
                  <span className={l.kind === 'candidate_failed' ? 'text-danger' : undefined}>{l.message}</span>
                </li>
              ))}
            </ol>
          )}
        </Card>

        {candidates.length > 0 && (
          <Card title="Ứng viên">
            <Table head={['Thuật toán', 'Trạng thái', primary ?? 'Chỉ số', 'Thời gian (giây)']} caption="Kết quả từng ứng viên">
              {candidates.map((c) => (
                <tr key={c.id}>
                  <Td className="font-medium">
                    {ALGO_LABELS[c.algorithm] ?? c.algorithm}
                    {c.isBest && <span className="ml-2 text-xs text-primary">(tốt nhất)</span>}
                  </Td>
                  <Td>{c.status === 'ok' ? <StatusBadge status="SUCCEEDED" /> : <StatusBadge status="FAILED" label={c.status} />}</Td>
                  <Td className="tabular-nums">{primary ? fmtMetric(c.metrics[primary]) : '—'}</Td>
                  <Td className="tabular-nums">{fmtNumber(c.trainingTimeSec, 1)}</Td>
                </tr>
              ))}
            </Table>
          </Card>
        )}

        {r.status === 'SUCCEEDED' && (
          <Card title="Artifact">
            {artifacts.loading ? (
              <LoadingState rows={2} />
            ) : !artifacts.data?.length ? (
              <EmptyState title="Không có artifact" />
            ) : (
              <Table head={['Tên', 'Loại', 'Dung lượng', 'SHA-256', '']} caption="Artifact được sinh">
                {artifacts.data.map((a) => (
                  <tr key={a.id}>
                    <Td className="font-mono text-xs">{a.name}</Td>
                    <Td>{a.kind}</Td>
                    <Td className="tabular-nums">{fmtBytes(a.sizeBytes)}</Td>
                    <Td className="font-mono text-xs">{a.sha256.slice(0, 12)}…</Td>
                    <Td>
                      <Button size="sm" variant="ghost" onClick={() => openArtifact(a)}>
                        <FileCode2 className="h-4 w-4" aria-hidden />
                        {a.kind === 'MODEL_BINARY' ? 'Tải xuống' : 'Xem'}
                      </Button>
                    </Td>
                  </tr>
                ))}
              </Table>
            )}
          </Card>
        )}
      </div>

      <Modal open={artifact !== null} onClose={() => setArtifact(null)} title="Nội dung artifact">
        {artifact && <CodeViewer files={artifact} />}
      </Modal>
    </>
  );
}
