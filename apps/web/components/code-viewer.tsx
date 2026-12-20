'use client';

import clsx from 'clsx';
import { Check, Copy } from 'lucide-react';
import { useState } from 'react';

/** Tabbed read-only viewer for generated files (filename → content). */
export function CodeViewer({ files }: { files: Record<string, string> }) {
  const names = Object.keys(files);
  const [active, setActive] = useState(names[0]);
  const [copied, setCopied] = useState(false);
  if (!names.length) return <p className="text-sm text-subtle">Không có tệp nào.</p>;
  const current = files[active] ?? '';
  return (
    <div className="overflow-hidden rounded-md border border-border">
      <div role="tablist" aria-label="Tệp được sinh" className="flex flex-wrap items-center gap-1 border-b border-border bg-muted px-2 py-1.5">
        {names.map((n) => (
          <button
            key={n}
            role="tab"
            aria-selected={n === active}
            onClick={() => setActive(n)}
            className={clsx('rounded px-2 py-1 font-mono text-xs', n === active ? 'bg-surface font-medium shadow-sm' : 'text-subtle hover:text-fg')}
          >
            {n}
          </button>
        ))}
        <button
          className="ml-auto inline-flex items-center gap-1 rounded px-2 py-1 text-xs hover:bg-surface"
          onClick={async () => {
            await navigator.clipboard.writeText(current);
            setCopied(true);
            setTimeout(() => setCopied(false), 1500);
          }}
        >
          {copied ? <Check className="h-3.5 w-3.5" aria-hidden /> : <Copy className="h-3.5 w-3.5" aria-hidden />}
          {copied ? 'Đã chép' : 'Chép'}
        </button>
      </div>
      <pre role="tabpanel" tabIndex={0} className="max-h-[60vh] overflow-auto bg-surface p-4 font-mono text-xs leading-relaxed">
        <code>{current}</code>
      </pre>
    </div>
  );
}
