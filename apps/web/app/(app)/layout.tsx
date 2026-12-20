'use client';

import { usePathname, useRouter } from 'next/navigation';
import { ReactNode, useEffect } from 'react';
import { AppShell } from '@/components/shell';
import { EmptyState, LoadingState } from '@/components/ui';
import { useSession } from '@/lib/hooks';

/** Every page in this group requires a session; unauthenticated users go to /login. */
export default function AuthedLayout({ children }: { children: ReactNode }) {
  const { me, loading, workspaceId } = useSession();
  const router = useRouter();
  const pathname = usePathname();

  useEffect(() => {
    if (!loading && !me) router.replace(`/login?next=${encodeURIComponent(pathname)}`);
  }, [loading, me, router, pathname]);

  if (loading || !me) {
    return (
      <div className="mx-auto max-w-3xl p-8">
        <LoadingState label="Đang tải phiên làm việc…" />
      </div>
    );
  }
  return (
    <AppShell>
      {workspaceId ? children : <EmptyState title="Bạn chưa thuộc workspace nào" description="Hãy nhờ quản trị viên mời bạn vào một workspace." />}
    </AppShell>
  );
}
