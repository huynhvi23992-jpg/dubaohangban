'use client';

import clsx from 'clsx';
import { AlertTriangle, CheckCircle2, CircleDashed, Info, Loader2, OctagonAlert, X, XCircle } from 'lucide-react';
import { ButtonHTMLAttributes, forwardRef, InputHTMLAttributes, ReactNode, SelectHTMLAttributes, TextareaHTMLAttributes, useEffect, useId, useRef } from 'react';
import type { ApiError } from '@/lib/api';

type Variant = 'primary' | 'secondary' | 'ghost' | 'danger';

export const Button = forwardRef<HTMLButtonElement, ButtonHTMLAttributes<HTMLButtonElement> & { variant?: Variant; loading?: boolean; size?: 'sm' | 'md' }>(
  ({ variant = 'primary', loading, size = 'md', className, children, disabled, ...rest }, ref) => (
    <button
      ref={ref}
      disabled={disabled || loading}
      aria-busy={loading || undefined}
      className={clsx(
        'inline-flex items-center justify-center gap-2 rounded-md font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-60',
        size === 'sm' ? 'h-8 px-3 text-sm' : 'h-10 px-4 text-sm',
        variant === 'primary' && 'bg-primary text-primary-fg hover:bg-primary/90',
        variant === 'secondary' && 'border border-border bg-surface text-fg hover:bg-muted',
        variant === 'ghost' && 'text-fg hover:bg-muted',
        variant === 'danger' && 'bg-danger text-white hover:bg-danger/90',
        className,
      )}
      {...rest}
    >
      {loading && <Loader2 className="h-4 w-4 animate-spin" aria-hidden />}
      {children}
    </button>
  ),
);
Button.displayName = 'Button';

export function Field({ label, hint, error, children, id }: { label: string; hint?: string; error?: string; children: (props: { id: string; 'aria-describedby'?: string; 'aria-invalid'?: boolean }) => ReactNode; id?: string }) {
  const auto = useId();
  const fid = id ?? auto;
  const hintId = hint ? `${fid}-hint` : undefined;
  const errId = error ? `${fid}-err` : undefined;
  return (
    <div className="space-y-1.5">
      <label htmlFor={fid} className="block text-sm font-medium">
        {label}
      </label>
      {children({ id: fid, 'aria-describedby': [hintId, errId].filter(Boolean).join(' ') || undefined, 'aria-invalid': error ? true : undefined })}
      {hint && (
        <p id={hintId} className="text-xs text-subtle">
          {hint}
        </p>
      )}
      {error && (
        <p id={errId} role="alert" className="text-xs text-danger">
          {error}
        </p>
      )}
    </div>
  );
}

const inputCls = 'w-full rounded-md border border-border bg-surface px-3 py-1.5 text-sm text-fg placeholder:text-subtle aria-[invalid=true]:border-danger';

export const Input = forwardRef<HTMLInputElement, InputHTMLAttributes<HTMLInputElement>>(({ className, ...p }, ref) => <input ref={ref} className={clsx(inputCls, 'h-10', className)} {...p} />);
Input.displayName = 'Input';
export const Textarea = forwardRef<HTMLTextAreaElement, TextareaHTMLAttributes<HTMLTextAreaElement>>(({ className, ...p }, ref) => <textarea ref={ref} className={clsx(inputCls, className)} {...p} />);
Textarea.displayName = 'Textarea';
export const Select = forwardRef<HTMLSelectElement, SelectHTMLAttributes<HTMLSelectElement>>(({ className, ...p }, ref) => <select ref={ref} className={clsx(inputCls, 'h-10', className)} {...p} />);
Select.displayName = 'Select';

export function Card({ title, actions, children, className }: { title?: ReactNode; actions?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section className={clsx('rounded-lg border border-border bg-surface', className)}>
      {(title || actions) && (
        <header className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-3">
          {title && <h2 className="text-sm font-semibold">{title}</h2>}
          {actions && <div className="flex flex-wrap gap-2">{actions}</div>}
        </header>
      )}
      <div className="p-4">{children}</div>
    </section>
  );
}

export function PageHeader({ title, description, actions }: { title: string; description?: string; actions?: ReactNode }) {
  return (
    <div className="mb-6 flex flex-wrap items-start justify-between gap-4">
      <div>
        <h1 className="text-xl font-semibold">{title}</h1>
        {description && <p className="mt-1 text-sm text-subtle">{description}</p>}
      </div>
      {actions && <div className="flex flex-wrap gap-2">{actions}</div>}
    </div>
  );
}

/** Status badges always pair color with an icon and a text label (never color alone). */
const STATUS: Record<string, { label: string; tone: 'good' | 'warning' | 'serious' | 'critical' | 'neutral' | 'info'; Icon: typeof Info }> = {
  SUCCEEDED: { label: 'Thành công', tone: 'good', Icon: CheckCircle2 },
  ACTIVE: { label: 'Đang hoạt động', tone: 'good', Icon: CheckCircle2 },
  HEALTHY: { label: 'Khoẻ', tone: 'good', Icon: CheckCircle2 },
  TRAINED: { label: 'Đã huấn luyện', tone: 'good', Icon: CheckCircle2 },
  PLANNED: { label: 'Đã lập kế hoạch', tone: 'info', Icon: Info },
  RUNNING: { label: 'Đang chạy', tone: 'info', Icon: Loader2 },
  TRAINING: { label: 'Đang huấn luyện', tone: 'info', Icon: Loader2 },
  PLANNING: { label: 'Đang lập kế hoạch', tone: 'info', Icon: Loader2 },
  QUEUED: { label: 'Đang chờ', tone: 'neutral', Icon: CircleDashed },
  PENDING: { label: 'Đang chờ', tone: 'neutral', Icon: CircleDashed },
  PENDING_APPROVAL: { label: 'Chờ duyệt', tone: 'warning', Icon: AlertTriangle },
  DEGRADED: { label: 'Suy giảm', tone: 'warning', Icon: AlertTriangle },
  WARNING: { label: 'Cảnh báo', tone: 'warning', Icon: AlertTriangle },
  SUPERSEDED: { label: 'Đã thay thế', tone: 'neutral', Icon: CircleDashed },
  ROLLED_BACK: { label: 'Đã rollback', tone: 'serious', Icon: OctagonAlert },
  STOPPED: { label: 'Đã dừng', tone: 'neutral', Icon: CircleDashed },
  CANCELLED: { label: 'Đã huỷ', tone: 'neutral', Icon: XCircle },
  REJECTED: { label: 'Từ chối', tone: 'serious', Icon: XCircle },
  FAILED: { label: 'Thất bại', tone: 'critical', Icon: XCircle },
  DOWN: { label: 'Mất kết nối', tone: 'critical', Icon: XCircle },
  CRITICAL: { label: 'Nghiêm trọng', tone: 'critical', Icon: OctagonAlert },
  INFO: { label: 'Thông tin', tone: 'info', Icon: Info },
  UNKNOWN: { label: 'Chưa kiểm tra', tone: 'neutral', Icon: CircleDashed },
  DRAFT: { label: 'Nháp', tone: 'neutral', Icon: CircleDashed },
};

const TONE: Record<string, string> = {
  good: 'border-[color:var(--status-good)] text-success',
  warning: 'border-[color:var(--status-warning)] text-warning',
  serious: 'border-[color:var(--status-serious)] text-fg',
  critical: 'border-[color:var(--status-critical)] text-danger',
  info: 'border-primary/50 text-primary',
  neutral: 'border-border text-subtle',
};

export function StatusBadge({ status, label }: { status: string; label?: string }) {
  const s = STATUS[status] ?? { label: status, tone: 'neutral', Icon: Info };
  const spin = status === 'RUNNING' || status === 'TRAINING' || status === 'PLANNING';
  return (
    <span className={clsx('inline-flex items-center gap-1 whitespace-nowrap rounded-full border bg-surface px-2 py-0.5 text-xs font-medium', TONE[s.tone])}>
      <s.Icon className={clsx('h-3.5 w-3.5', spin && 'animate-spin')} aria-hidden />
      {label ?? s.label}
    </span>
  );
}

export function Badge({ children }: { children: ReactNode }) {
  return <span className="inline-flex items-center rounded-md bg-muted px-2 py-0.5 text-xs font-medium text-fg">{children}</span>;
}

export function Skeleton({ className }: { className?: string }) {
  return <div className={clsx('animate-pulse rounded-md bg-muted', className)} aria-hidden />;
}

export function LoadingState({ label = 'Đang tải…', rows = 3 }: { label?: string; rows?: number }) {
  return (
    <div role="status" aria-live="polite" className="space-y-3">
      <span className="sr-only">{label}</span>
      {Array.from({ length: rows }).map((_, i) => (
        <Skeleton key={i} className="h-10 w-full" />
      ))}
    </div>
  );
}

export function EmptyState({ icon, title, description, action }: { icon?: ReactNode; title: string; description?: string; action?: ReactNode }) {
  return (
    <div className="flex flex-col items-center justify-center rounded-lg border border-dashed border-border px-6 py-12 text-center">
      {icon && <div className="mb-3 text-subtle" aria-hidden>{icon}</div>}
      <h3 className="text-sm font-semibold">{title}</h3>
      {description && <p className="mt-1 max-w-md text-sm text-subtle">{description}</p>}
      {action && <div className="mt-4">{action}</div>}
    </div>
  );
}

export function ErrorState({ error, onRetry }: { error: ApiError | Error | null; onRetry?: () => void }) {
  if (!error) return null;
  const cid = (error as ApiError).correlationId;
  return (
    <div role="alert" className="rounded-lg border border-[color:var(--status-critical)] bg-surface p-4">
      <div className="flex items-start gap-3">
        <XCircle className="mt-0.5 h-5 w-5 shrink-0 text-danger" aria-hidden />
        <div className="flex-1 text-sm">
          <p className="font-medium">Không tải được dữ liệu</p>
          <p className="mt-1 text-subtle">{error.message}</p>
          {cid && <p className="mt-1 font-mono text-xs text-subtle">Mã tra cứu: {cid}</p>}
        </div>
        {onRetry && (
          <Button size="sm" variant="secondary" onClick={onRetry}>
            Thử lại
          </Button>
        )}
      </div>
    </div>
  );
}

/** Native <dialog>: focus trapping, Esc to close and inert background for free. */
export function Modal({ open, onClose, title, children, footer }: { open: boolean; onClose: () => void; title: string; children: ReactNode; footer?: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) d.showModal();
    if (!open && d.open) d.close();
  }, [open]);
  return (
    <dialog ref={ref} aria-labelledby={titleId} onClose={onClose} className="w-[min(92vw,40rem)] rounded-lg border border-border bg-surface p-0 text-fg shadow-xl">
      <div className="flex items-center justify-between border-b border-border px-5 py-3">
        <h2 id={titleId} className="text-base font-semibold">
          {title}
        </h2>
        <button onClick={onClose} className="rounded p-1 hover:bg-muted" aria-label="Đóng">
          <X className="h-4 w-4" aria-hidden />
        </button>
      </div>
      <div className="max-h-[70vh] overflow-y-auto px-5 py-4">{children}</div>
      {footer && <div className="flex justify-end gap-2 border-t border-border px-5 py-3">{footer}</div>}
    </dialog>
  );
}

export function Stat({ label, value, hint }: { label: string; value: ReactNode; hint?: ReactNode }) {
  return (
    <div className="rounded-lg border border-border bg-surface p-4">
      <p className="text-xs font-medium uppercase tracking-wide text-subtle">{label}</p>
      <p className="mt-1 text-2xl font-semibold tabular-nums">{value}</p>
      {hint && <p className="mt-1 text-xs text-subtle">{hint}</p>}
    </div>
  );
}

export function Table({ head, children, caption }: { head: ReactNode[]; children: ReactNode; caption?: string }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-left text-sm">
        {caption && <caption className="sr-only">{caption}</caption>}
        <thead className="border-b border-border text-xs uppercase text-subtle">
          <tr>
            {head.map((h, i) => (
              <th key={i} scope="col" className="whitespace-nowrap px-3 py-2 font-medium">
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y divide-border">{children}</tbody>
      </table>
    </div>
  );
}

export function Td({ children, className }: { children: ReactNode; className?: string }) {
  return <td className={clsx('px-3 py-2 align-middle', className)}>{children}</td>;
}

export function Progress({ value, label }: { value: number; label: string }) {
  const pct = Math.round(Math.max(0, Math.min(1, value)) * 100);
  return (
    <div role="progressbar" aria-label={label} aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100} className="h-2 w-full overflow-hidden rounded-full bg-muted">
      <div className="h-full rounded-full bg-primary transition-all" style={{ width: `${pct}%` }} />
    </div>
  );
}
