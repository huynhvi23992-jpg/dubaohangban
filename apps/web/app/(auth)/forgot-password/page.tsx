'use client';

import Link from 'next/link';
import { FormEvent, useState } from 'react';
import { ForgotPasswordSchema } from '@modelforge/shared';
import { Button, Field, Input } from '@/components/ui';
import { api } from '@/lib/api';
import { errMsg, FieldErrors, validate } from '@/lib/forms';

export default function ForgotPasswordPage() {
  const [errors, setErrors] = useState<FieldErrors>({});
  const [done, setDone] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const { data, errors } = validate(ForgotPasswordSchema, { email: new FormData(e.currentTarget).get('email') });
    setErrors(errors);
    if (!data) return;
    setBusy(true);
    setFormError(null);
    try {
      const res = await api<{ message: string }>('/auth/forgot-password', { method: 'POST', json: data });
      setDone(res.message);
    } catch (err) {
      setFormError(errMsg(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <h1 className="text-xl font-semibold">Quên mật khẩu</h1>
      {done ? (
        <p role="status" className="mt-4 text-sm">
          {done}
        </p>
      ) : (
        <form onSubmit={onSubmit} noValidate className="mt-6 space-y-4">
          {formError && (
            <p role="alert" className="text-sm text-danger">
              {formError}
            </p>
          )}
          <Field label="Email" hint="Chúng tôi sẽ gửi liên kết đặt lại mật khẩu (hết hạn sau 30 phút)." error={errors.email}>
            {(p) => <Input {...p} name="email" type="email" autoComplete="email" required />}
          </Field>
          <Button type="submit" loading={busy} className="w-full">
            Gửi liên kết
          </Button>
        </form>
      )}
      <p className="mt-4 text-sm">
        <Link href="/login" className="text-primary hover:underline">
          Quay lại đăng nhập
        </Link>
      </p>
    </>
  );
}
