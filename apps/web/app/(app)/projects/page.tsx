'use client';

import Link from 'next/link';
import { FolderKanban, Plus } from 'lucide-react';
import { useState } from 'react';
import { EmptyState, ErrorState, Input, LoadingState, PageHeader, StatusBadge, Table, Td } from '@/components/ui';
import { fmtDate, PROBLEM_LABELS } from '@/lib/format';
import { useWsApi } from '@/lib/hooks';
import { useCan } from '@/lib/perm';
import type { ProjectListItem } from '@/lib/types';

export default function ProjectsPage() {
  const { data, error, loading, reload } = useWsApi<ProjectListItem[]>('/projects', [], 10_000);
  const can = useCan();
  const [q, setQ] = useState('');
  const rows = (data ?? []).filter((p) => p.name.toLowerCase().includes(q.trim().toLowerCase()));
  const newBtn = can('project:write') && (
    <Link href="/models/new" className="inline-flex h-10 items-center gap-2 rounded-md bg-primary px-4 text-sm font-medium text-primary-fg hover:bg-primary/90">
      <Plus className="h-4 w-4" aria-hidden />
      Tạo mô hình
    </Link>
  );

  return (
    <>
      <PageHeader title="Dự án mô hình" description="Mỗi dự án gồm mô tả, kế hoạch huấn luyện, các lần chạy và mô hình kết quả." actions={newBtn} />
      {loading && !data ? (
        <LoadingState />
      ) : error ? (
        <ErrorState error={error} onRetry={reload} />
      ) : !data?.length ? (
        <EmptyState icon={<FolderKanban className="h-8 w-8" />} title="Chưa có dự án nào" description="Bắt đầu bằng cách mô tả mô hình bạn muốn xây dựng." action={newBtn} />
      ) : (
        <div className="space-y-4">
          <div className="max-w-xs">
            <label htmlFor="q" className="sr-only">
              Tìm dự án
            </label>
            <Input id="q" type="search" placeholder="Tìm theo tên…" value={q} onChange={(e) => setQ(e.target.value)} />
          </div>
          <div className="rounded-lg border border-border bg-surface">
            <Table head={['Tên', 'Bài toán', 'Dữ liệu', 'Trạng thái', 'Lần chạy gần nhất', 'Cập nhật']} caption="Danh sách dự án">
              {rows.map((p) => (
                <tr key={p.id}>
                  <Td>
                    <Link href={`/projects/${p.id}`} className="font-medium hover:underline">
                      {p.name}
                    </Link>
                  </Td>
                  <Td>{p.problemType ? PROBLEM_LABELS[p.problemType] ?? p.problemType : '—'}</Td>
                  <Td>
                    {p.datasetVersion.dataset.name} <span className="text-subtle">v{p.datasetVersion.version}</span>
                  </Td>
                  <Td>
                    <StatusBadge status={p.status} />
                  </Td>
                  <Td>{p.runs[0] ? <StatusBadge status={p.runs[0].status} /> : '—'}</Td>
                  <Td className="whitespace-nowrap text-subtle">{fmtDate(p.updatedAt)}</Td>
                </tr>
              ))}
            </Table>
            {!rows.length && <p className="p-4 text-sm text-subtle">Không có dự án khớp “{q}”.</p>}
          </div>
        </div>
      )}
    </>
  );
}
