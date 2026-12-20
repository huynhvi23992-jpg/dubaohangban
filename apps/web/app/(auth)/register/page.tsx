'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { FormEvent, useState } from 'react';
import { RegisterSchema } from '@modelforge/shared';
import { Button, Field, Input } from '@/components/ui';
import { api, setAccessToken } from '@/lib/api';
import { errMsg, FieldErrors, serverFieldErrors, validate } from '@/lib/forms';
import { useSession } from '@/lib/hooks';

export default function RegisterPage() {
  const router = useRouter();
  const { reload } = useSession();
  const [errors, setErrors] = useState<FieldErrors>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const fd = new FormData(e.currentTarget);
    const raw = {
      name: fd.get('name'),
      email: fd.get('email'),
      password: fd.get('password'),
      workspaceName: (fd.get('workspaceName') as string) || undefined,
    };
    const { data, errors } = validate(RegisterSchema, raw);
    if (fd.get('password') !== fd.get('confirm')) errors.confirm = 'Mật khẩu nhập lại không khớp';
    setErrors(errors);
    setFormError(null);
    if (!data || errors.confirm) return;
    setBusy(true);
    try {
      const res = await api<{ accessToken: string }>('/auth/register', { method: 'POST', json: data });
      setAccessToken(res.accessToken);
      await reload();
      router.replace('/dashboard');
    } catch (err) {
      setErrors(serverFieldErrors(err));
      setFormError(errMsg(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <h1 className="text-xl font-semibold">Tạo tài khoản</h1>
      <p className="mt-1 text-sm text-subtle">Bạn sẽ là Owner của workspace đầu tiên.</p>
      <form onSubmit={onSubmit} noValidate className="mt-6 space-y-4">
        {formError && (
          <p role="alert" className="rounded-md border border-[color:var(--status-critical)] px-3 py-2 text-sm text-danger">
            {formError}
          </p>
        )}
        <Field label="Họ tên" error={errors.name}>
          {(p) => <Input {...p} name="name" autoComplete="name" maxLength={120} required />}
        </Field>
        <Field label="Email" error={errors.email}>
          {(p) => <Input {...p} name="email" type="email" autoComplete="email" required />}
        </Field>
        <Field label="Mật khẩu" hint="Tối thiểu 12 ký tự, có chữ hoa, chữ thường và chữ số." error={errors.password}>
          {(p) => <Input {...p} name="password" type="password" autoComplete="new-password" minLength={12} maxLength={128} required />}
        </Field>
        <Field label="Nhập lại mật khẩu" error={errors.confirm}>
          {(p) => <Input {...p} name="confirm" type="password" autoComplete="new-password" required />}
        </Field>
        <Field label="Tên workspace (tuỳ chọn)" error={errors.workspaceName}>
          {(p) => <Input {...p} name="workspaceName" maxLength={120} placeholder="Ví dụ: Phòng Dữ liệu" />}
        </Field>
        <Button type="submit" loading={busy} className="w-full">
          Tạo tài khoản
        </Button>
      </form>
      <p className="mt-4 text-sm">
        Đã có tài khoản?{' '}
        <Link href="/login" className="text-primary hover:underline">
          Đăng nhập
        </Link>
      </p>
    </>
  );
}
