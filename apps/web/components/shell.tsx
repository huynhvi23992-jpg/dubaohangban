'use client';

import clsx from 'clsx';
import {
  Activity,
  Boxes,
  Database,
  FolderKanban,
  KeyRound,
  LayoutDashboard,
  LogOut,
  Menu,
  Plus,
  Rocket,
  ScrollText,
  Settings,
  UserRound,
  Users,
  X,
  TrendingUp,
} from 'lucide-react';
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { ReactNode, useEffect, useState } from 'react';
import { ROLE_LABELS, type Permission } from '@modelforge/shared';
import { useSession } from '@/lib/hooks';
import { useCan } from '@/lib/perm';
import { ThemeToggle } from './theme';

interface NavItem {
  href: string;
  label: string;
  Icon: typeof Activity;
  perm?: Permission;
}

const NAV: { section: string; items: NavItem[] }[] = [
  {
    section: 'Xây dựng',
    items: [
      { href: '/dashboard', label: 'Tổng quan', Icon: LayoutDashboard },
      { href: '/projects', label: 'Dự án mô hình', Icon: FolderKanban, perm: 'project:read' },
      { href: '/datasets', label: 'Dữ liệu', Icon: Database, perm: 'dataset:read' },
      { href: '/forecasts', label: 'Dự báo bán hàng', Icon: TrendingUp, perm: 'model:read' },
      { href: '/registry', label: 'Registry', Icon: Boxes, perm: 'model:read' },
    ],
  },
  {
    section: 'Vận hành',
    items: [
      { href: '/deployments', label: 'Triển khai', Icon: Rocket, perm: 'deployment:read' },
      { href: '/monitoring', label: 'Giám sát', Icon: Activity, perm: 'monitoring:read' },
      { href: '/audit', label: 'Nhật ký audit', Icon: ScrollText, perm: 'audit:read' },
    ],
  },
  {
    section: 'Cài đặt',
    items: [
      { href: '/settings/providers', label: 'Nhà cung cấp AI', Icon: KeyRound, perm: 'provider:read' },
      { href: '/settings/members', label: 'Thành viên', Icon: Users, perm: 'workspace:read' },
      { href: '/settings/profile', label: 'Hồ sơ', Icon: UserRound },
    ],
  },
];

function NavList({ onNavigate }: { onNavigate?: () => void }) {
  const pathname = usePathname();
  const can = useCan();
  return (
    <nav aria-label="Điều hướng chính" className="flex-1 space-y-5 overflow-y-auto px-3 py-4">
      {NAV.map((g) => {
        const items = g.items.filter((i) => !i.perm || can(i.perm));
        if (!items.length) return null;
        return (
          <div key={g.section}>
            <p className="px-2 pb-1 text-xs font-medium uppercase tracking-wide text-subtle">{g.section}</p>
            <ul className="space-y-0.5">
              {items.map(({ href, label, Icon }) => {
                const active = pathname === href || pathname.startsWith(`${href}/`);
                return (
                  <li key={href}>
                    <Link
                      href={href}
                      onClick={onNavigate}
                      aria-current={active ? 'page' : undefined}
                      className={clsx(
                        'flex items-center gap-2.5 rounded-md px-2 py-2 text-sm',
                        active ? 'bg-primary/10 font-medium text-primary' : 'text-fg hover:bg-muted',
                      )}
                    >
                      <Icon className="h-4 w-4 shrink-0" aria-hidden />
                      {label}
                    </Link>
                  </li>
                );
              })}
            </ul>
          </div>
        );
      })}
    </nav>
  );
}

function WorkspaceSwitcher() {
  const { me, workspaceId, setWorkspaceId, role } = useSession();
  if (!me) return null;
  return (
    <div className="border-b border-border px-3 py-3">
      <label htmlFor="ws-switch" className="mb-1 block text-xs font-medium text-subtle">
        Workspace
      </label>
      <select
        id="ws-switch"
        value={workspaceId ?? ''}
        onChange={(e) => setWorkspaceId(e.target.value)}
        className="h-9 w-full rounded-md border border-border bg-surface px-2 text-sm"
      >
        {me.memberships.map((m) => (
          <option key={m.workspace.id} value={m.workspace.id}>
            {m.workspace.name}
          </option>
        ))}
      </select>
      {role && <p className="mt-1 text-xs text-subtle">Vai trò: {ROLE_LABELS[role]}</p>}
    </div>
  );
}

function Brand() {
  return (
    <Link href="/dashboard" className="flex items-center gap-2 font-semibold">
      <span className="inline-flex h-7 w-7 items-center justify-center rounded-md bg-primary text-xs font-bold text-primary-fg" aria-hidden>
        MF
      </span>
      ModelForge
    </Link>
  );
}

export function AppShell({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const pathname = usePathname();
  const router = useRouter();
  const { me, logout } = useSession();
  const can = useCan();

  useEffect(() => setOpen(false), [pathname]);
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    document.addEventListener('keydown', onKey);
    document.body.style.overflow = 'hidden';
    return () => {
      document.removeEventListener('keydown', onKey);
      document.body.style.overflow = '';
    };
  }, [open]);

  const sidebar = (
    <>
      <WorkspaceSwitcher />
      <NavList onNavigate={() => setOpen(false)} />
    </>
  );

  return (
    <div className="min-h-screen">
      <a href="#main" className="sr-only focus:not-sr-only focus:fixed focus:left-2 focus:top-2 focus:z-50 focus:rounded focus:bg-surface focus:px-3 focus:py-2">
        Bỏ qua tới nội dung chính
      </a>

      {/* Desktop sidebar */}
      <aside className="fixed inset-y-0 left-0 z-30 hidden w-64 flex-col border-r border-border bg-surface lg:flex">
        <div className="flex h-14 items-center border-b border-border px-4">
          <Brand />
        </div>
        {sidebar}
      </aside>

      {/* Mobile drawer */}
      {open && (
        <div className="fixed inset-0 z-40 lg:hidden" role="dialog" aria-modal="true" aria-label="Menu điều hướng">
          <div className="absolute inset-0 bg-black/40" onClick={() => setOpen(false)} aria-hidden />
          <aside className="absolute inset-y-0 left-0 flex w-72 max-w-[85vw] flex-col bg-surface shadow-xl">
            <div className="flex h-14 items-center justify-between border-b border-border px-4">
              <Brand />
              <button className="rounded p-2 hover:bg-muted" onClick={() => setOpen(false)} aria-label="Đóng menu">
                <X className="h-5 w-5" aria-hidden />
              </button>
            </div>
            {sidebar}
          </aside>
        </div>
      )}

      <div className="lg:pl-64">
        <header className="sticky top-0 z-20 flex h-14 items-center gap-2 border-b border-border bg-surface/95 px-4 backdrop-blur">
          <button className="rounded p-2 hover:bg-muted lg:hidden" onClick={() => setOpen(true)} aria-label="Mở menu" aria-expanded={open}>
            <Menu className="h-5 w-5" aria-hidden />
          </button>
          <div className="lg:hidden">
            <Brand />
          </div>
          <div className="ml-auto flex items-center gap-1">
            {can('project:write') && (
              <Link href="/models/new" className="hidden h-9 items-center gap-1.5 rounded-md bg-primary px-3 text-sm font-medium text-primary-fg hover:bg-primary/90 sm:inline-flex">
                <Plus className="h-4 w-4" aria-hidden />
                Tạo mô hình
              </Link>
            )}
            <ThemeToggle />
            <Link href="/settings/profile" className="inline-flex h-9 w-9 items-center justify-center rounded-md hover:bg-muted" aria-label={`Hồ sơ của ${me?.name ?? ''}`} title={me?.email}>
              <Settings className="h-4 w-4" aria-hidden />
            </Link>
            <button
              className="inline-flex h-9 w-9 items-center justify-center rounded-md hover:bg-muted"
              aria-label="Đăng xuất"
              title="Đăng xuất"
              onClick={async () => {
                await logout();
                router.replace('/login');
              }}
            >
              <LogOut className="h-4 w-4" aria-hidden />
            </button>
          </div>
        </header>
        <main id="main" className="mx-auto max-w-7xl px-4 py-6 sm:px-6">
          {children}
        </main>
      </div>
    </div>
  );
}
