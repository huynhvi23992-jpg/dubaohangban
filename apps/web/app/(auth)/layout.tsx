import type { ReactNode } from 'react';
import { ThemeToggle } from '@/components/theme';

export default function AuthLayout({ children }: { children: ReactNode }) {
  return (
    <div className="flex min-h-screen flex-col">
      <header className="flex h-14 items-center justify-between px-4">
        <span className="flex items-center gap-2 font-semibold">
          <span className="inline-flex h-7 w-7 items-center justify-center rounded-md bg-primary text-xs font-bold text-primary-fg" aria-hidden>
            MF
          </span>
          ModelForge
        </span>
        <ThemeToggle />
      </header>
      <main className="flex flex-1 items-start justify-center px-4 py-10 sm:items-center">
        <div className="w-full max-w-md rounded-lg border border-border bg-surface p-6 shadow-sm">{children}</div>
      </main>
    </div>
  );
}
