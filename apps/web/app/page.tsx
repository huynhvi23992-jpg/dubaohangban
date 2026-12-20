'use client';

import { useRouter } from 'next/navigation';
import { useEffect } from 'react';
import { LoadingState } from '@/components/ui';
import { useSession } from '@/lib/hooks';

export default function Home() {
  const { me, loading } = useSession();
  const router = useRouter();
  useEffect(() => {
    if (!loading) router.replace(me ? '/dashboard' : '/login');
  }, [me, loading, router]);
  return (
    <div className="mx-auto max-w-md p-8">
      <LoadingState label="Đang kiểm tra phiên đăng nhập…" rows={2} />
    </div>
  );
}
