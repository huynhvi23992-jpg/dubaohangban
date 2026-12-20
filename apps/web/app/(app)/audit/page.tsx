'use client';

import { FormEvent, Fragment, useCallback, useEffect, useState } from 'react';
import { Button, EmptyState, ErrorState, Input, LoadingState, PageHeader, StatusBadge, Table, Td } from '@/components/ui';
import { api, ApiError } from '@/lib/api';
import { fmtDate } from '@/lib/format';
import { useSession } from '@/lib/hooks';
import type { AuditEntry } from '@/lib/types';

const RESOURCE_TYPES = ['', 'project', 'plan', 'training_run', 'dataset', 'provider', 'deployment', 'model_version', 'membership', 'workspace', 'alert', 'user'];

export default function AuditPage() {
  const { workspaceId } = useSession();
  const [items, setItems] = useState<AuditEntry[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [filters, setFilters] = useState({ action: '', resourceType: '' });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<ApiError | null>(null);
  const [open, setOpen] = useState<string | null>(null);

  const load = useCallback(
    async (after: string | null) => {
      setLoading(true);
      const q = new URLSearchParams({ limit: '50' });
      if (filters.action) q.set('action', filters.action);
      if (filters.resourceType) q.set('resourceType', filters.resourceType);
      if (after) q.set('cursor', after);
      try {
        const r = await api<{ items: AuditEntry[]; nextCursor: string | null }>(`/workspaces/${workspaceId}/audit-logs?${q}`);
        setItems((prev) => (after ? [...prev, ...r.items] : r.items));
        setCursor(r.nextCursor);
        setError(null);
      } catch (e) {
        setError(e as ApiError);
      } finally {
        setLoading(false);
      }
    },
    [workspaceId, filters],
  );

  useEffect(() => {
    load(null);
  }, [load]);

  function onFilter(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const fd = new FormData(e.currentTarget);
    setFilters({ action: String(fd.get('action') ?? '').trim().slice(0, 100), resourceType: String(fd.get('resourceType') ?? '') });
  }

  return (
    <>
      <PageHeader title="Nhật ký audit" description="Mọi thao tác quan trọng: đăng nhập, prompt, kế hoạch, huấn luyện, duyệt và triển khai, thay đổi key. Bí mật đã được che trước khi lưu." />
      <form onSubmit={onFilter} className="mb-4 flex flex-wrap items-end gap-3">
        <div>
          <label htmlFor="action" className="mb-1 block text-xs font-medium text-subtle">
            Hành động bắt đầu bằng
          </label>
          <Input id="action" name="action" placeholder="deployment." maxLength={100} className="w-56" />
        </div>
        <div>
          <label htmlFor="resourceType" className="mb-1 block text-xs font-medium text-subtle">
            Loại tài nguyên
          </label>
          <select id="resourceType" name="resourceType" className="h-10 w-48 rounded-md border border-border bg-surface px-3 text-sm">
            {RESOURCE_TYPES.map((t) => (
              <option key={t} value={t}>
                {t || 'Tất cả'}
              </option>
            ))}
          </select>
        </div>
        <Button type="submit" variant="secondary">
          Lọc
        </Button>
      </form>
      {error ? (
        <ErrorState error={error} onRetry={() => load(null)} />
      ) : loading && !items.length ? (
        <LoadingState rows={6} />
      ) : !items.length ? (
        <EmptyState title="Không có bản ghi nào" />
      ) : (
        <div className="rounded-lg border border-border bg-surface">
          <Table head={['Thời điểm', 'Hành động', 'Tài nguyên', 'Tác nhân', 'Kết quả', '']} caption="Nhật ký audit">
            {items.map((a) => (
              <Fragment key={a.id}>
                <tr>
                  <Td className="whitespace-nowrap">{fmtDate(a.createdAt)}</Td>
                  <Td className="font-mono text-xs">{a.action}</Td>
                  <Td className="text-xs">
                    {a.resourceType ?? '—'}
                    {a.resourceId && <span className="block font-mono text-subtle">{a.resourceId.slice(0, 8)}…</span>}
                  </Td>
                  <Td className="text-xs">
                    {a.actorType}
                    {a.actorId && <span className="block font-mono text-subtle">{a.actorId.slice(0, 8)}…</span>}
                  </Td>
                  <Td>
                    <StatusBadge status={a.outcome === 'success' ? 'SUCCEEDED' : 'FAILED'} label={a.outcome === 'success' ? 'Thành công' : a.outcome} />
                  </Td>
                  <Td>
                    <Button size="sm" variant="ghost" aria-expanded={open === a.id} onClick={() => setOpen(open === a.id ? null : a.id)}>
                      {open === a.id ? 'Ẩn' : 'Chi tiết'}
                    </Button>
                  </Td>
                </tr>
                {open === a.id && (
                  <tr>
                    <td colSpan={6} className="bg-muted px-3 py-2">
                      <pre className="overflow-x-auto font-mono text-xs">{JSON.stringify({ metadata: a.metadata, ip: a.ip, correlationId: a.correlationId }, null, 2)}</pre>
                    </td>
                  </tr>
                )}
              </Fragment>
            ))}
          </Table>
          {cursor && (
            <div className="border-t border-border p-3 text-center">
              <Button variant="secondary" loading={loading} onClick={() => load(cursor)}>
                Tải thêm
              </Button>
            </div>
          )}
        </div>
      )}
    </>
  );
}
