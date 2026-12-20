'use client';

import Link from 'next/link';
import { Plus } from 'lucide-react';
import { BarChart } from '@/components/charts';
import { useToast } from '@/components/toast';
import { Button, Card, EmptyState, ErrorState, LoadingState, PageHeader, Stat, StatusBadge, Table, Td, Progress } from '@/components/ui';
import { api } from '@/lib/api';
import { fmtDate, fmtInt, fmtNumber, fmtPct } from '@/lib/format';
import { errMsg } from '@/lib/forms';
import { useSession, useWsApi } from '@/lib/hooks';
import { useCan } from '@/lib/perm';
import type { DashboardData } from '@/lib/types';

export default function DashboardPage() {
  const { data, error, loading, reload } = useWsApi<DashboardData>('/dashboard', [], 15_000);
  const { workspaceId } = useSession();
  const can = useCan();
  const toast = useToast();

  async function ack(id: string) {
    try {
      await api(`/workspaces/${workspaceId}/alerts/${id}/ack`, { method: 'POST' });
      toast('success', 'Đã xác nhận cảnh báo');
      reload();
    } catch (e) {
      toast('error', errMsg(e));
    }
  }

  return (
    <>
      <PageHeader
        title="Tổng quan"
        description="Tình trạng mô hình, triển khai và cảnh báo trong workspace."
        actions={
          can('project:write') && (
            <Link href="/models/new" className="inline-flex h-10 items-center gap-2 rounded-md bg-primary px-4 text-sm font-medium text-primary-fg hover:bg-primary/90">
              <Plus className="h-4 w-4" aria-hidden />
              Tạo mô hình mới
            </Link>
          )
        }
      />
      {loading && !data ? (
        <LoadingState rows={4} />
      ) : error ? (
        <ErrorState error={error} onRetry={reload} />
      ) : data ? (
        <div className="space-y-6">
          <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
            <Stat label="Triển khai đang chạy" value={fmtInt(data.totals.activeDeployments)} />
            <Stat label="Mô hình đã đăng ký" value={fmtInt(data.totals.registeredModels)} />
            <Stat label="Dự đoán 24 giờ" value={fmtInt(data.totals.predictions24h)} />
            <Stat label="Cảnh báo mở" value={fmtInt(data.totals.openAlerts)} hint={data.totals.openAlerts ? 'Cần xem xét' : 'Không có vấn đề'} />
          </div>

          <div className="grid gap-6 lg:grid-cols-2">
            <Card title="Lần huấn luyện gần đây">
              {data.recentRuns.length === 0 ? (
                <EmptyState title="Chưa có lần huấn luyện nào" description="Tạo mô hình đầu tiên để bắt đầu." />
              ) : (
                <ul className="divide-y divide-border">
                  {data.recentRuns.map((r) => (
                    <li key={r.id} className="flex items-center gap-3 py-2.5">
                      <div className="min-w-0 flex-1">
                        <Link href={`/runs/${r.id}`} className="block truncate text-sm font-medium hover:underline">
                          {r.project.name}
                        </Link>
                        <p className="text-xs text-subtle">{fmtDate(r.createdAt)}</p>
                        {r.status === 'RUNNING' && (
                          <div className="mt-1.5">
                            <Progress value={r.progress} label={`Tiến độ ${r.project.name}`} />
                          </div>
                        )}
                      </div>
                      <StatusBadge status={r.status} />
                    </li>
                  ))}
                </ul>
              )}
            </Card>

            <Card title="Cảnh báo chưa xử lý">
              {data.alerts.length === 0 ? (
                <EmptyState title="Không có cảnh báo" description="Mọi triển khai đang hoạt động bình thường." />
              ) : (
                <ul className="divide-y divide-border">
                  {data.alerts.map((a) => (
                    <li key={a.id} className="flex items-start gap-3 py-2.5">
                      <StatusBadge status={a.severity} />
                      <div className="min-w-0 flex-1 text-sm">
                        <p>{a.message}</p>
                        <p className="text-xs text-subtle">{fmtDate(a.createdAt)}</p>
                      </div>
                      {can('deployment:write') && (
                        <Button size="sm" variant="secondary" onClick={() => ack(a.id)}>
                          Xác nhận
                        </Button>
                      )}
                    </li>
                  ))}
                </ul>
              )}
            </Card>
          </div>

          <Card title="Triển khai đang hoạt động (24 giờ)">
            {data.deployments.length === 0 ? (
              <EmptyState title="Chưa có triển khai nào đang chạy" />
            ) : (
              <Table head={['Tên', 'Môi trường', 'Yêu cầu', 'Tỷ lệ lỗi', 'p95']} caption="Triển khai đang hoạt động">
                {data.deployments.map((d) => (
                  <tr key={d.id}>
                    <Td>
                      <Link href={`/deployments/${d.id}`} className="font-medium hover:underline">
                        {d.name}
                      </Link>
                    </Td>
                    <Td>{d.environment === 'PRODUCTION' ? 'Production' : 'Staging'}</Td>
                    <Td className="tabular-nums">{fmtInt(d.requests24h)}</Td>
                    <Td className="tabular-nums">{fmtPct(d.errorRate)}</Td>
                    <Td className="tabular-nums">{d.p95LatencyMs == null ? '—' : `${fmtNumber(d.p95LatencyMs)} ms`}</Td>
                  </tr>
                ))}
              </Table>
            )}
          </Card>

          {data.providerUsage.length > 0 && (
            <Card title="Sử dụng nhà cung cấp AI tháng này">
              <BarChart title="Số token theo nhà cung cấp" items={data.providerUsage.map((u) => ({ label: u.name, value: u.tokens }))} valueLabel="Token" formatValue={(v) => fmtInt(v)} />
            </Card>
          )}
        </div>
      ) : null}
    </>
  );
}
