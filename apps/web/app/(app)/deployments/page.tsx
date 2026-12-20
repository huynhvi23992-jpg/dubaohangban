'use client';

import { Rocket } from 'lucide-react';
import Link from 'next/link';
import { EmptyState, ErrorState, LoadingState, PageHeader, StatusBadge, Table, Td } from '@/components/ui';
import { ALGO_LABELS, fmtDate } from '@/lib/format';
import { useWsApi } from '@/lib/hooks';
import type { Deployment } from '@/lib/types';

export default function DeploymentsPage() {
  const { data, error, loading, reload } = useWsApi<Deployment[]>('/deployments', [], 15_000);
  return (
    <>
      <PageHeader title="Triển khai" description="Endpoint REST và batch cho mô hình. Tạo triển khai mới từ Model registry." />
      {loading && !data ? (
        <LoadingState />
      ) : error ? (
        <ErrorState error={error} onRetry={reload} />
      ) : !data?.length ? (
        <EmptyState icon={<Rocket className="h-8 w-8" />} title="Chưa có triển khai nào" action={<Link href="/registry" className="text-sm text-primary hover:underline">Mở Model registry</Link>} />
      ) : (
        <div className="rounded-lg border border-border bg-surface">
          <Table head={['Tên', 'Môi trường', 'Trạng thái', 'Mô hình đang chạy', 'Chờ duyệt', 'Tạo lúc']} caption="Danh sách triển khai">
            {data.map((d) => {
              const active = d.revisions.find((r) => r.id === d.activeRevisionId);
              const pending = d.revisions.filter((r) => r.status === 'PENDING_APPROVAL').length;
              return (
                <tr key={d.id}>
                  <Td>
                    <Link href={`/deployments/${d.id}`} className="font-medium hover:underline">
                      {d.name}
                    </Link>
                    <p className="font-mono text-xs text-subtle">{d.slug}</p>
                  </Td>
                  <Td>{d.environment === 'PRODUCTION' ? 'Production' : 'Staging'}</Td>
                  <Td>
                    <StatusBadge status={d.status} />
                  </Td>
                  <Td>{active ? `${active.modelVersion.registeredModel.name} v${active.modelVersion.version} (${ALGO_LABELS[active.modelVersion.algorithm] ?? active.modelVersion.algorithm})` : '—'}</Td>
                  <Td>{pending ? <StatusBadge status="PENDING_APPROVAL" label={`${pending} chờ duyệt`} /> : '—'}</Td>
                  <Td className="whitespace-nowrap text-subtle">{fmtDate(d.createdAt)}</Td>
                </tr>
              );
            })}
          </Table>
        </div>
      )}
    </>
  );
}
