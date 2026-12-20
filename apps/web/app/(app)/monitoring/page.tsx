'use client';

import Link from 'next/link';
import { BarChart } from '@/components/charts';
import { useToast } from '@/components/toast';
import { Button, Card, EmptyState, ErrorState, LoadingState, PageHeader, StatusBadge, Table, Td } from '@/components/ui';
import { api } from '@/lib/api';
import { fmtDate, fmtInt, fmtNumber, fmtPct } from '@/lib/format';
import { errMsg } from '@/lib/forms';
import { useSession, useWsApi } from '@/lib/hooks';
import { useCan } from '@/lib/perm';
import type { DashboardData } from '@/lib/types';

/** Health status of a deployment derived from 24h error rate (5% critical, 1% warning). */
function health(errorRate: number, requests: number) {
  if (!requests) return 'UNKNOWN';
  if (errorRate > 0.05) return 'CRITICAL';
  if (errorRate > 0.01) return 'WARNING';
  return 'HEALTHY';
}

export default function MonitoringPage() {
  const { data, error, loading, reload } = useWsApi<DashboardData>('/dashboard', [], 30_000);
  const { workspaceId } = useSession();
  const can = useCan();
  const toast = useToast();

  if (loading && !data) return <LoadingState rows={5} />;
  if (error) return <ErrorState error={error} onRetry={reload} />;
  if (!data) return null;

  return (
    <>
      <PageHeader title="Giám sát" description="Sức khoẻ endpoint, độ trễ, tỷ lệ lỗi và drift dữ liệu. Snapshot được tính mỗi 5 phút." />
      <div className="space-y-6">
        <Card title="Endpoint đang hoạt động (24 giờ)">
          {!data.deployments.length ? (
            <EmptyState title="Không có endpoint nào đang chạy" />
          ) : (
            <Table head={['Endpoint', 'Sức khoẻ', 'Yêu cầu', 'Tỷ lệ lỗi', 'p95']} caption="Sức khoẻ endpoint">
              {data.deployments.map((d) => (
                <tr key={d.id}>
                  <Td>
                    <Link href={`/deployments/${d.id}`} className="font-medium hover:underline">
                      {d.name}
                    </Link>
                    <span className="ml-2 text-xs text-subtle">{d.environment === 'PRODUCTION' ? 'Production' : 'Staging'}</span>
                  </Td>
                  <Td>
                    <StatusBadge status={health(d.errorRate, d.requests24h)} label={d.requests24h ? undefined : 'Chưa có lưu lượng'} />
                  </Td>
                  <Td className="tabular-nums">{fmtInt(d.requests24h)}</Td>
                  <Td className="tabular-nums">{fmtPct(d.errorRate, 2)}</Td>
                  <Td className="tabular-nums">{d.p95LatencyMs == null ? '—' : `${fmtNumber(d.p95LatencyMs)} ms`}</Td>
                </tr>
              ))}
            </Table>
          )}
        </Card>

        {data.deployments.some((d) => d.requests24h > 0) && (
          <Card>
            <BarChart title="Số yêu cầu 24 giờ theo endpoint" items={data.deployments.map((d) => ({ label: d.name, value: d.requests24h }))} valueLabel="Yêu cầu" formatValue={(v) => fmtInt(v)} />
          </Card>
        )}

        <Card title="Cảnh báo chưa xử lý">
          {!data.alerts.length ? (
            <EmptyState title="Không có cảnh báo" />
          ) : (
            <Table head={['Mức độ', 'Loại', 'Nội dung', 'Thời điểm', '']} caption="Cảnh báo">
              {data.alerts.map((a) => (
                <tr key={a.id}>
                  <Td>
                    <StatusBadge status={a.severity} />
                  </Td>
                  <Td className="font-mono text-xs">{a.type}</Td>
                  <Td>{a.message}</Td>
                  <Td className="whitespace-nowrap text-subtle">{fmtDate(a.createdAt)}</Td>
                  <Td>
                    {can('deployment:write') && (
                      <Button
                        size="sm"
                        variant="secondary"
                        onClick={async () => {
                          try {
                            await api(`/workspaces/${workspaceId}/alerts/${a.id}/ack`, { method: 'POST' });
                            toast('success', 'Đã xác nhận');
                            reload();
                          } catch (e) {
                            toast('error', errMsg(e));
                          }
                        }}
                      >
                        Xác nhận
                      </Button>
                    )}
                  </Td>
                </tr>
              ))}
            </Table>
          )}
        </Card>

        <Card title="Nhà cung cấp AI tháng này">
          {!data.providerUsage.length ? (
            <EmptyState title="Chưa dùng nhà cung cấp AI nào trong tháng" />
          ) : (
            <Table head={['Nhà cung cấp', 'Loại', 'Yêu cầu', 'Lỗi', 'Token']} caption="Sử dụng nhà cung cấp AI">
              {data.providerUsage.map((u) => (
                <tr key={u.name}>
                  <Td className="font-medium">{u.name}</Td>
                  <Td>{u.kind}</Td>
                  <Td className="tabular-nums">{fmtInt(u.requests)}</Td>
                  <Td className="tabular-nums">{fmtInt(u.failures)}</Td>
                  <Td className="tabular-nums">{fmtInt(u.tokens)}</Td>
                </tr>
              ))}
            </Table>
          )}
        </Card>
      </div>
    </>
  );
}
