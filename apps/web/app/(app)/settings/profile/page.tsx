'use client';

import { FormEvent, useState } from 'react';
import { ChangePasswordSchema, CreateWorkspaceSchema, ROLE_LABELS, UpdateProfileSchema } from '@modelforge/shared';
import { useToast } from '@/components/toast';
import { Badge, Button, Card, Field, Input, PageHeader } from '@/components/ui';
import { api } from '@/lib/api';
import { errMsg, FieldErrors, serverFieldErrors, validate } from '@/lib/forms';
import { useSession } from '@/lib/hooks';

export default function ProfilePage() {
  const { me, reload, setWorkspaceId } = useSession();
  const toast = useToast();
  const [pErr, setPErr] = useState<FieldErrors>({});
  const [pwErr, setPwErr] = useState<FieldErrors>({});
  const [wsErr, setWsErr] = useState<FieldErrors>({});
  const [busy, setBusy] = useState<string | null>(null);
  if (!me) return null;

  async function submit<T>(key: string, fn: () => Promise<T>, setErr: (e: FieldErrors) => void, ok: string) {
    setBusy(key);
    try {
      const r = await fn();
      toast('success', ok);
      return r;
    } catch (e) {
      setErr(serverFieldErrors(e));
      toast('error', errMsg(e));
    } finally {
      setBusy(null);
    }
  }

  async function saveProfile(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const fd = new FormData(e.currentTarget);
    const avatar = String(fd.get('avatarUrl') ?? '').trim();
    const { data, errors } = validate(UpdateProfileSchema, { name: fd.get('name'), avatarUrl: avatar || null });
    setPErr(errors);
    if (data && (await submit('profile', () => api('/auth/me', { method: 'PATCH', json: data }), setPErr, 'Đã lưu hồ sơ')) !== undefined) reload();
  }

  async function changePassword(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget;
    const fd = new FormData(form);
    const { data, errors } = validate(ChangePasswordSchema, { currentPassword: fd.get('currentPassword'), newPassword: fd.get('newPassword') });
    if (fd.get('newPassword') !== fd.get('confirm')) errors.confirm = 'Mật khẩu nhập lại không khớp';
    setPwErr(errors);
    if (!data || errors.confirm) return;
    if ((await submit('pw', () => api('/auth/change-password', { method: 'POST', json: data }), setPwErr, 'Đã đổi mật khẩu; các phiên khác đã bị đăng xuất')) !== undefined) form.reset();
  }

  async function createWorkspace(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget;
    const { data, errors } = validate(CreateWorkspaceSchema, { name: new FormData(form).get('name') });
    setWsErr(errors);
    if (!data) return;
    const ws = await submit('ws', () => api<{ id: string }>('/workspaces', { method: 'POST', json: data }), setWsErr, 'Đã tạo workspace');
    if (ws) {
      form.reset();
      await reload();
      setWorkspaceId(ws.id);
    }
  }

  return (
    <>
      <PageHeader title="Hồ sơ" description={me.email} />
      <div className="grid gap-6 lg:grid-cols-2">
        <Card title="Thông tin cá nhân">
          <form onSubmit={saveProfile} noValidate className="space-y-4">
            <Field label="Họ tên" error={pErr.name}>
              {(p) => <Input {...p} name="name" defaultValue={me.name} maxLength={120} autoComplete="name" />}
            </Field>
            <Field label="Ảnh đại diện (URL HTTPS, tuỳ chọn)" error={pErr.avatarUrl}>
              {(p) => <Input {...p} name="avatarUrl" type="url" defaultValue={me.avatarUrl ?? ''} placeholder="https://…" />}
            </Field>
            <Button type="submit" loading={busy === 'profile'}>
              Lưu
            </Button>
          </form>
        </Card>

        <Card title="Đổi mật khẩu">
          <form onSubmit={changePassword} noValidate className="space-y-4">
            <Field label="Mật khẩu hiện tại" error={pwErr.currentPassword}>
              {(p) => <Input {...p} name="currentPassword" type="password" autoComplete="current-password" />}
            </Field>
            <Field label="Mật khẩu mới" hint="Tối thiểu 12 ký tự, có chữ hoa, chữ thường và chữ số." error={pwErr.newPassword}>
              {(p) => <Input {...p} name="newPassword" type="password" autoComplete="new-password" />}
            </Field>
            <Field label="Nhập lại mật khẩu mới" error={pwErr.confirm}>
              {(p) => <Input {...p} name="confirm" type="password" autoComplete="new-password" />}
            </Field>
            <Button type="submit" loading={busy === 'pw'}>
              Đổi mật khẩu
            </Button>
          </form>
        </Card>

        <Card title="Workspace của bạn">
          <ul className="mb-4 space-y-2 text-sm">
            {me.memberships.map((m) => (
              <li key={m.workspace.id} className="flex items-center justify-between gap-2">
                <span>{m.workspace.name}</span>
                <Badge>{ROLE_LABELS[m.role]}</Badge>
              </li>
            ))}
          </ul>
          <form onSubmit={createWorkspace} noValidate className="flex flex-wrap items-end gap-3">
            <div className="min-w-[12rem] flex-1">
              <Field label="Tạo workspace mới" error={wsErr.name}>
                {(p) => <Input {...p} name="name" maxLength={120} placeholder="Tên workspace" />}
              </Field>
            </div>
            <Button type="submit" variant="secondary" loading={busy === 'ws'}>
              Tạo
            </Button>
          </form>
        </Card>
      </div>
    </>
  );
}
