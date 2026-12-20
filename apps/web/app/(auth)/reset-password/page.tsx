'use client';

import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { FormEvent, Suspense, useState } from 'react';
import { ResetPasswordSchema } from '@modelforge/shared';
import { Button, Field, Input } from '@/components/ui';
import { api } from '@/lib/api';
import { errMsg, FieldErrors, validate } from '@/lib/forms';
import { useToast } from '@/components/toast';

function ResetForm() {
  const params = useSearchParams();
  const router = useRouter();
  const toast = useToast();
  const token = params.get('token') ?? '';
  const [errors, setErrors] = useState<FieldErrors>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const fd = new FormData(e.currentTarget);
    const { data, errors } = validate(ResetPasswordSchema, { token, password: fd.get('password') });
    if (fd.get('password') !== fd.get('confirm')) errors.confirm = 'Mật khẩu nhập lại không khớp';
    setErrors(errors);
    if (errors.token) setFormError('Liên kết không hợp lệ hoặc đã hết hạn.');
    if (!data || errors.confirm) return;
    setBusy(true);
    try {
      await api('/auth/reset-password', { method: 'POST', json: data });
      toast('success', 'Đã đặt lại mật khẩu. Hãy đăng nhập lại.');
      router.replace('/login');
    } catch (err) {
      setFormError(errMsg(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <h1 className="text-xl font-semibold">Đặt lại mật khẩu</h1>
      <form onSubmit={onSubmit} noValidate className="mt-6 space-y-4">
        {formError && (
          <p role="alert" className="text-sm text-danger">
            {formError}
          </p>
        )}
        <Field label="Mật khẩu mới" hint="Tối thiểu 12 ký tự, có chữ hoa, chữ thường và chữ số." error={errors.password}>
          {(p) => <Input {...p} name="password" type="password" autoComplete="new-password" required />}
        </Field>
        <Field label="Nhập lại mật khẩu" error={errors.confirm}>
          {(p) => <Input {...p} name="confirm" type="password" autoComplete="new-password" required />}
        </Field>
        <Button type="submit" loading={busy} className="w-full">
          Đặt lại mật khẩu
        </Button>
      </form>
      <p className="mt-4 text-sm">
        <Link href="/login" className="text-primary hover:underline">
          Quay lại đăng nhập
        </Link>
      </p>
    </>
  );
}

export default function ResetPasswordPage() {
  return (
    <Suspense>
      <ResetForm />
    </Suspense>
  );
}
