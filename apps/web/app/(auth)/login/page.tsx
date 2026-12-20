'use client';

import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { FormEvent, Suspense, useState } from 'react';
import { LoginSchema } from '@modelforge/shared';
import { Button, Field, Input } from '@/components/ui';
import { api, setAccessToken } from '@/lib/api';
import { errMsg, FieldErrors, serverFieldErrors, validate } from '@/lib/forms';
import { useSession } from '@/lib/hooks';

function safeNext(n: string | null) {
  // Only same-origin relative paths: blocks open redirects such as //evil.com.
  return n && n.startsWith('/') && !n.startsWith('//') ? n : '/dashboard';
}

function LoginForm() {
  const router = useRouter();
  const params = useSearchParams();
  const { reload } = useSession();
  const [errors, setErrors] = useState<FieldErrors>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const fd = new FormData(e.currentTarget);
    const { data, errors } = validate(LoginSchema, { email: fd.get('email'), password: fd.get('password') });
    setErrors(errors);
    setFormError(null);
    if (!data) return;
    setBusy(true);
    try {
      const res = await api<{ accessToken: string }>('/auth/login', { method: 'POST', json: data });
      setAccessToken(res.accessToken);
      await reload();
      router.replace(safeNext(params.get('next')));
    } catch (err) {
      setErrors(serverFieldErrors(err));
      setFormError(errMsg(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <h1 className="text-xl font-semibold">Đăng nhập</h1>
      <p className="mt-1 text-sm text-subtle">Chào mừng quay lại ModelForge.</p>
      <form onSubmit={onSubmit} noValidate className="mt-6 space-y-4">
        {formError && (
          <p role="alert" className="rounded-md border border-[color:var(--status-critical)] px-3 py-2 text-sm text-danger">
            {formError}
          </p>
        )}
        <Field label="Email" error={errors.email}>
          {(p) => <Input {...p} name="email" type="email" autoComplete="email" required />}
        </Field>
        <Field label="Mật khẩu" error={errors.password}>
          {(p) => <Input {...p} name="password" type="password" autoComplete="current-password" required />}
        </Field>
        <Button type="submit" loading={busy} className="w-full">
          Đăng nhập
        </Button>
      </form>
      <div className="mt-4 flex justify-between text-sm">
        <Link href="/forgot-password" className="text-primary hover:underline">
          Quên mật khẩu?
        </Link>
        <Link href="/register" className="text-primary hover:underline">
          Tạo tài khoản
        </Link>
      </div>
    </>
  );
}

export default function LoginPage() {
  return (
    <Suspense>
      <LoginForm />
    </Suspense>
  );
}
