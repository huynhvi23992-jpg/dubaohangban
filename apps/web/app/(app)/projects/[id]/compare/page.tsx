'use client';

import Link from 'next/link';
import { useParams } from 'next/navigation';
import { LOWER_IS_BETTER } from '@modelforge/shared';
import { BarChart, Heatmap } from '@/components/charts';
import { Badge, Card, EmptyState, ErrorState, LoadingState, PageHeader, StatusBadge, Table, Td } from '@/components/ui';
import { ALGO_LABELS, fmtDate, fmtDuration, fmtMetric } from '@/lib/format';
import { useWsApi } from '@/lib/hooks';
import type { Candidate, Comparison } from '@/lib/types';

function confusion(c: Candidate) {
  const cm = c.confusionMatrix;
  if (!cm) return null;
  if (Array.isArray(cm)) return { labels: cm.map((_, i) => String(i)), matrix: cm };
  return cm;
}

export default function ComparePage() {
  const { id } = useParams<{ id: string }>();
  const { data, error, loading, reload } = useWsApi<Comparison>(`/projects/${id}/comparison`, [id]);

  if (loading && !data) return <LoadingState rows={5} />;
  if (error) return <ErrorState error={error} onRetry={reload} />;
  if (!data?.run) {
    return (
      <>
        <PageHeader title="So sánh mô hình" />
        <EmptyState title="Chưa có lần huấn luyện thành công" description="Kết quả so sánh sẽ xuất hiện sau khi huấn luyện xong." action={<Link href={`/projects/${id}`} className="text-sm text-primary hover:underline">Quay lại dự án</Link>} />
      </>
    );
  }

  const primary = data.primaryMetric ?? '';
  const lowerBetter = LOWER_IS_BETTER.has(primary);
  const ok = data.candidates.filter((c) => c.status === 'ok');
  const metricKeys = Array.from(new Set(ok.flatMap((c) => Object.keys(c.metrics).filter((k) => typeof c.metrics[k] === 'number')))).sort((a, b) => (a === primary ? -1 : b === primary ? 1 : a.localeCompare(b)));
  const best = data.candidates.find((c) => c.isBest) ?? ok[0];
  const cm = best ? confusion(best) : null;
  const ranked = [...ok].sort((a, b) => ((a.metrics[primary] ?? 0) - (b.metrics[primary] ?? 0)) * (lowerBetter ? 1 : -1));

  return (
    <>
      <PageHeader
        title="So sánh mô hình"
        description={`Lần huấn luyện ${fmtDate(data.run.createdAt)} · seed ${data.run.seed} · chỉ số chính: ${primary} (${lowerBetter ? 'càng thấp càng tốt' : 'càng cao càng tốt'})`}
        actions={
          <Link href={`/projects/${id}`} className="inline-flex h-10 items-center rounded-md border border-border bg-surface px-4 text-sm font-medium hover:bg-muted">
            Về dự án
          </Link>
        }
      />
      <div className="space-y-6">
        {best && (
          <Card title="Mô hình tốt nhất">
            <div className="flex flex-wrap items-center gap-3 text-sm">
              <span className="text-lg font-semibold">{ALGO_LABELS[best.algorithm] ?? best.algorithm}</span>
              <Badge>
                {primary} = {fmtMetric(best.metrics[primary])}
              </Badge>
              {data.modelVersion && (
                <Link href="/registry" className="text-primary hover:underline">
                  Đã đăng ký phiên bản v{data.modelVersion.version}
                </Link>
              )}
            </div>
            {data.run.dataSplit && (
              <p className="mt-2 text-xs text-subtle">
                Chia dữ liệu:{' '}
                {Object.entries(data.run.dataSplit)
                  .map(([k, v]) => `${k}=${v}`)
                  .join(' · ')}
              </p>
            )}
          </Card>
        )}

        <Card title="Bảng xếp hạng ứng viên">
          <Table head={['Thuật toán', 'Trạng thái', ...metricKeys, 'Thời gian']} caption="So sánh các thuật toán ứng viên">
            {[...ranked, ...data.candidates.filter((c) => c.status !== 'ok')].map((c) => (
              <tr key={c.id} className={c.isBest ? 'bg-primary/5' : undefined}>
                <Td className="font-medium">
                  {ALGO_LABELS[c.algorithm] ?? c.algorithm}
                  {c.isBest && <span className="ml-2 text-xs text-primary">(tốt nhất)</span>}
                </Td>
                <Td>{c.status === 'ok' ? <StatusBadge status="SUCCEEDED" /> : <StatusBadge status={c.status === 'skipped' ? 'CANCELLED' : 'FAILED'} label={c.status === 'skipped' ? 'Bỏ qua' : 'Lỗi'} />}</Td>
                {metricKeys.map((k) => (
                  <Td key={k} className={k === primary ? 'font-semibold tabular-nums' : 'tabular-nums'}>
                    {fmtMetric(c.metrics[k])}
                  </Td>
                ))}
                <Td className="whitespace-nowrap tabular-nums">{fmtDuration(c.trainingTimeSec)}</Td>
              </tr>
            ))}
          </Table>
          {data.candidates.some((c) => c.error) && (
            <ul className="mt-3 space-y-1 text-xs text-subtle">
              {data.candidates
                .filter((c) => c.error)
                .map((c) => (
                  <li key={c.id}>
                    {ALGO_LABELS[c.algorithm] ?? c.algorithm}: {c.error}
                  </li>
                ))}
            </ul>
          )}
        </Card>

        {ok.length > 1 && (
          <Card>
            <BarChart
              title={`${primary} theo thuật toán`}
              description={lowerBetter ? 'Thấp hơn là tốt hơn' : 'Cao hơn là tốt hơn'}
              items={ranked.map((c) => ({ label: ALGO_LABELS[c.algorithm] ?? c.algorithm, value: c.metrics[primary] ?? 0 }))}
              valueLabel={primary}
              highlight={best ? ALGO_LABELS[best.algorithm] ?? best.algorithm : undefined}
            />
          </Card>
        )}

        <div className="grid gap-6 lg:grid-cols-2">
          {best && best.featureImportance.length > 0 && (
            <Card>
              <BarChart title="Mức độ quan trọng của đặc trưng" description={`Mô hình ${ALGO_LABELS[best.algorithm] ?? best.algorithm}, 15 đặc trưng đầu`} items={best.featureImportance.slice(0, 15).map((f) => ({ label: f.feature, value: f.importance }))} valueLabel="Độ quan trọng" />
            </Card>
          )}
          {cm && cm.matrix.length > 0 && (
            <Card>
              <Heatmap title="Ma trận nhầm lẫn" description="Trên tập kiểm tra; hàng là nhãn thật, cột là nhãn dự đoán" rows={cm.labels} cols={cm.labels} matrix={cm.matrix} mode="sequential" rowLabel="Nhãn thật" colLabel="Dự đoán" />
            </Card>
          )}
        </div>
      </div>
    </>
  );
}
