'use client';

import { Database, Plus } from 'lucide-react';
import Link from 'next/link';
import { useState } from 'react';
import { ConnectDatasetForm, UploadDatasetForm } from '@/components/dataset-forms';
import { useToast } from '@/components/toast';
import { Button, EmptyState, ErrorState, LoadingState, Modal, PageHeader, StatusBadge, Table, Td } from '@/components/ui';
import { fmtBytes, fmtDate, fmtInt } from '@/lib/format';
import { useWsApi } from '@/lib/hooks';
import { useCan } from '@/lib/perm';
import type { Dataset } from '@/lib/types';

const SOURCE: Record<string, string> = { UPLOAD: 'Tải lên', SQL: 'SQL', GOOGLE_SHEETS: 'Google Sheets', S3: 'S3' };

export default function DatasetsPage() {
  const { data, error, loading, reload } = useWsApi<Dataset[]>('/datasets', [], 8_000);
  const can = useCan();
  const toast = useToast();
  const [mode, setMode] = useState<'upload' | 'connect' | null>(null);
  const actions = can('dataset:write') && (
    <>
      <Button variant="secondary" onClick={() => setMode('connect')}>
        Kết nối nguồn
      </Button>
      <Button onClick={() => setMode('upload')}>
        <Plus className="h-4 w-4" aria-hidden />
        Tải lên dữ liệu
      </Button>
    </>
  );

  return (
    <>
      <PageHeader title="Dữ liệu" description="Tải lên tệp hoặc kết nối nguồn dữ liệu. Mỗi lần thay đổi tạo một phiên bản mới, có checksum." actions={actions} />
      {loading && !data ? (
        <LoadingState />
      ) : error ? (
        <ErrorState error={error} onRetry={reload} />
      ) : !data?.length ? (
        <EmptyState icon={<Database className="h-8 w-8" />} title="Chưa có dữ liệu" description="Hỗ trợ CSV, Excel, JSON, Parquet, PostgreSQL/MySQL, Google Sheets và S3." action={actions} />
      ) : (
        <div className="rounded-lg border border-border bg-surface">
          <Table head={['Tên', 'Nguồn', 'Phiên bản', 'Dòng × cột', 'Dung lượng', 'Phân tích', 'Cập nhật']} caption="Danh sách dữ liệu">
            {data.map((d) => {
              const v = d.versions[0];
              return (
                <tr key={d.id}>
                  <Td>
                    <Link href={`/datasets/${d.id}`} className="font-medium hover:underline">
                      {d.name}
                    </Link>
                  </Td>
                  <Td>{SOURCE[d.sourceKind] ?? d.sourceKind}</Td>
                  <Td>{v ? `v${v.version}` : '—'}</Td>
                  <Td className="tabular-nums">{v?.rowCount != null ? `${fmtInt(v.rowCount)} × ${v.columnCount}` : '—'}</Td>
                  <Td className="tabular-nums">{v ? fmtBytes(v.sizeBytes) : '—'}</Td>
                  <Td>{v ? <StatusBadge status={v.profileStatus} /> : <StatusBadge status="PENDING" />}</Td>
                  <Td className="whitespace-nowrap text-subtle">{fmtDate(v?.createdAt ?? d.createdAt)}</Td>
                </tr>
              );
            })}
          </Table>
        </div>
      )}

      <Modal open={mode === 'upload'} onClose={() => setMode(null)} title="Tải lên dữ liệu">
        {mode === 'upload' && (
          <UploadDatasetForm
            onDone={() => {
              setMode(null);
              toast('success', 'Đã tải lên, đang phân tích dữ liệu');
              reload();
            }}
          />
        )}
      </Modal>
      <Modal open={mode === 'connect'} onClose={() => setMode(null)} title="Kết nối nguồn dữ liệu">
        {mode === 'connect' && (
          <ConnectDatasetForm
            onDone={() => {
              setMode(null);
              toast('success', 'Đã kết nối, đang trích xuất và phân tích');
              reload();
            }}
          />
        )}
      </Modal>
    </>
  );
}
