'use client';

import { Monitor, Moon, Sun } from 'lucide-react';
import { useEffect, useState } from 'react';

type Mode = 'light' | 'dark' | 'system';
const KEY = 'mf.theme';

function apply(mode: Mode) {
  const dark = mode === 'dark' || (mode === 'system' && window.matchMedia('(prefers-color-scheme: dark)').matches);
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
}

/** Inline script run before paint, avoiding a flash of the wrong theme. */
export const themeInitScript = `(function(){try{var m=localStorage.getItem('${KEY}')||'system';var d=m==='dark'||(m==='system'&&matchMedia('(prefers-color-scheme: dark)').matches);document.documentElement.dataset.theme=d?'dark':'light';}catch(e){}})();`;

export function ThemeToggle() {
  const [mode, setMode] = useState<Mode>('system');
  useEffect(() => {
    setMode((localStorage.getItem(KEY) as Mode) || 'system');
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = () => (localStorage.getItem(KEY) ?? 'system') === 'system' && apply('system');
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);
  const next: Record<Mode, Mode> = { light: 'dark', dark: 'system', system: 'light' };
  const label: Record<Mode, string> = { light: 'Giao diện sáng', dark: 'Giao diện tối', system: 'Theo hệ thống' };
  const Icon = mode === 'light' ? Sun : mode === 'dark' ? Moon : Monitor;
  return (
    <button
      type="button"
      className="inline-flex h-9 w-9 items-center justify-center rounded-md hover:bg-muted"
      aria-label={`${label[mode]} – nhấn để chuyển sang ${label[next[mode]].toLowerCase()}`}
      title={label[mode]}
      onClick={() => {
        const m = next[mode];
        localStorage.setItem(KEY, m);
        setMode(m);
        apply(m);
      }}
    >
      <Icon className="h-4 w-4" aria-hidden />
    </button>
  );
}
