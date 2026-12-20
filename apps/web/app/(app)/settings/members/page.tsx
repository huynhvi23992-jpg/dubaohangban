'use client';

import { UserPlus } from 'lucide-react';
import { FormEvent, useState } from 'react';
import { InviteMemberSchema, ROLE_LABELS, ROLE_RANK, ROLES, type Role } from '@modelforge/shared';
import { useToast } from '@/components/toast';
import { Badge, Button, Card, ErrorState, Field, Input, LoadingState, Modal, PageHeader, Select, Table, Td } from '@/components/ui';
import { api } from '@/lib/api';
import { fmtDate } from '@/lib/format';
import { errMsg, FieldErrors, serverFieldErrors, validate } from '@/lib/forms';
import { useSession, useWsApi } from '@/lib/hooks';
import { useCan } from '@/lib/perm';
import type { Member } from '@/lib/types';

const ROLE_DESC: Record<Role, string> = {
  OWNER: 'Toàn quyền, kể cả xoá workspace',
  ADMIN: 'Quản lý thành viên, nhà cung cấp, duyệt triển khai',
  DATA_SCIENTIST: 'Dữ liệu, huấn luyện, đề xuất triển khai',
  DEVELOPER: 'Dùng mô hình, tạo triển khai và API key',
  VIEWER: 'Chỉ xem',
};

export default function MembersPage() {
  const { data, error, loading, reload } = useWsApi<Member[]>('/members');
  const { workspaceId, role, me } = useSession();
  const can = useCan();
  const toast = useToast();
  const manage = can('members:manage');
  const [inviteOpen, setInviteOpen] = useState(false);
  const [errors, setErrors] = useState<FieldErrors>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [removeFor, setRemoveFor] = useState<Member | null>(null);
  const myRank = role ? ROLE_RANK[role] : 0;
  const grantable = ROLES.filter((r) => ROLE_RANK[r] <= myRank);
  const base = `/workspaces/${workspaceId}/members`;

  async function act(key: string, fn: () => Promise<unknown>, ok: string) {
    setBusy(key);
    try {
      await fn();
      toast('success', ok);
      reload();
      return true;
    } catch (e) {
      toast('error', errMsg(e));
      return false;
    } finally {
      setBusy(null);
    }
  }

  async function invite(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const fd = new FormData(e.currentTarget);
    const { data, errors } = validate(InviteMemberSchema, { email: fd.get('email'), role: fd.get('role') });
    setErrors(errors);
    if (!data) return;
    setBusy('invite');
    try {
      await api(base, { method: 'POST', json: data });
      toast('success', 'Đã thêm thành viên');
      setInviteOpen(false);
      reload();
    } catch (err) {
      setErrors({ ...serverFieldErrors(err), _: errMsg(err) });
    } finally {
      setBusy(null);
    }
  }

  return (
    <>
      <PageHeader
        title="Thành viên"
        description="Phân quyền theo 5 vai trò. Không thể gán vai trò cao hơn vai trò của chính mình."
        actions={
          manage && (
            <Button
              onClick={() => {
                setErrors({});
                setInviteOpen(true);
              }}
            >
              <UserPlus className="h-4 w-4" aria-hidden />
              Thêm thành viên
            </Button>
          )
        }
      />
      {loading && !data ? (
        <LoadingState />
      ) : error ? (
        <ErrorState error={error} onRetry={reload} />
      ) : (
        <div className="space-y-6">
          <div className="rounded-lg border border-border bg-surface">
            <Table head={['Tên', 'Email', 'Vai trò', 'Tham gia', '']} caption="Thành viên workspace">
              {data?.map((m) => {
                const editable = manage && m.user.id !== me?.id && ROLE_RANK[m.role as Role] <= myRank;
                return (
                  <tr key={m.id}>
                    <Td className="font-medium">
                      {m.user.name}
                      {m.user.id === me?.id && <span className="ml-2 text-xs text-subtle">(bạn)</span>}
                    </Td>
                    <Td>{m.user.email}</Td>
                    <Td>
                      {editable ? (
                        <>
                          <label htmlFor={`role-${m.id}`} className="sr-only">
                            Vai trò của {m.user.name}
                          </label>
                          <Select id={`role-${m.id}`} className="h-8 w-44" value={m.role} disabled={busy === m.id} onChange={(e) => act(m.id, () => api(`${base}/${m.id}`, { method: 'PATCH', json: { role: e.target.value } }), 'Đã đổi vai trò')}>
                            {grantable.map((r) => (
                              <option key={r} value={r}>
                                {ROLE_LABELS[r]}
                              </option>
                            ))}
                          </Select>
                        </>
                      ) : (
                        <Badge>{ROLE_LABELS[m.role as Role] ?? m.role}</Badge>
                      )}
                    </Td>
                    <Td className="whitespace-nowrap text-subtle">{fmtDate(m.createdAt)}</Td>
                    <Td>
                      {editable && (
                        <Button size="sm" variant="ghost" onClick={() => setRemoveFor(m)}>
                          Gỡ
                        </Button>
                      )}
                    </Td>
                  </tr>
                );
              })}
            </Table>
          </div>
          <Card title="Vai trò và quyền">
            <ul className="grid gap-2 text-sm sm:grid-cols-2">
              {ROLES.map((r) => (
                <li key={r}>
                  <span className="font-medium">{ROLE_LABELS[r]}:</span> <span className="text-subtle">{ROLE_DESC[r]}</span>
                </li>
              ))}
            </ul>
          </Card>
        </div>
      )}

      <Modal open={inviteOpen} onClose={() => setInviteOpen(false)} title="Thêm thành viên">
        <form onSubmit={invite} noValidate className="space-y-4">
          {errors._ && (
            <p role="alert" className="text-sm text-danger">
              {errors._}
            </p>
          )}
          <Field label="Email" hint="Người dùng cần đã có tài khoản ModelForge." error={errors.email}>
            {(p) => <Input {...p} name="email" type="email" autoComplete="off" />}
          </Field>
          <Field label="Vai trò" error={errors.role}>
            {(p) => (
              <Select {...p} name="role" defaultValue="VIEWER">
                {grantable.map((r) => (
                  <option key={r} value={r}>
                    {ROLE_LABELS[r]} – {ROLE_DESC[r]}
                  </option>
                ))}
              </Select>
            )}
          </Field>
          <Button type="submit" loading={busy === 'invite'}>
            Thêm
          </Button>
        </form>
      </Modal>

      <Modal
        open={removeFor !== null}
        onClose={() => setRemoveFor(null)}
        title="Gỡ thành viên?"
        footer={
          <>
            <Button variant="secondary" onClick={() => setRemoveFor(null)}>
              Huỷ
            </Button>
            <Button variant="danger" loading={busy === 'remove'} onClick={async () => removeFor && (await act('remove', () => api(`${base}/${removeFor.id}`, { method: 'DELETE' }), 'Đã gỡ thành viên')) && setRemoveFor(null)}>
              Gỡ
            </Button>
          </>
        }
      >
        <p className="text-sm">{removeFor?.user.name} sẽ mất quyền truy cập workspace này ngay lập tức.</p>
      </Modal>
    </>
  );
}
