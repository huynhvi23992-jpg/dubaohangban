'use client';

import { createContext, ReactNode, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import type { Role } from '@modelforge/shared';
import { api, ApiError, onAuthChange, refreshSession, setAccessToken } from './api';

export interface Me {
  id: string;
  email: string;
  name: string;
  avatarUrl: string | null;
  memberships: { role: Role; workspace: { id: string; name: string; slug: string } }[];
}

interface SessionCtx {
  me: Me | null;
  loading: boolean;
  workspaceId: string | null;
  role: Role | null;
  setWorkspaceId: (id: string) => void;
  reload: () => Promise<void>;
  logout: () => Promise<void>;
}

const Ctx = createContext<SessionCtx | null>(null);
const WS_KEY = 'mf.workspace';

export function SessionProvider({ children }: { children: ReactNode }) {
  const [me, setMe] = useState<Me | null>(null);
  const [loading, setLoading] = useState(true);
  const [workspaceId, setWs] = useState<string | null>(null);

  const reload = useCallback(async () => {
    try {
      const data = await api<Me>('/auth/me');
      setMe(data);
      const stored = typeof window !== 'undefined' ? localStorage.getItem(WS_KEY) : null;
      const valid = data.memberships.find((m) => m.workspace.id === stored);
      setWs(valid ? valid.workspace.id : (data.memberships[0]?.workspace.id ?? null));
    } catch {
      setMe(null);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    // Restore the session from the refresh cookie on first load.
    refreshSession().then((ok) => (ok ? reload() : setLoading(false)));
    return onAuthChange((authed) => {
      if (!authed) setMe(null);
    });
  }, [reload]);

  const value = useMemo<SessionCtx>(
    () => ({
      me,
      loading,
      workspaceId,
      role: me?.memberships.find((m) => m.workspace.id === workspaceId)?.role ?? null,
      setWorkspaceId: (id) => {
        localStorage.setItem(WS_KEY, id);
        setWs(id);
      },
      reload,
      logout: async () => {
        await api('/auth/logout', { method: 'POST' }).catch(() => undefined);
        setAccessToken(null);
        setMe(null);
      },
    }),
    [me, loading, workspaceId, reload],
  );
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useSession(): SessionCtx {
  const ctx = useContext(Ctx);
  if (!ctx) throw new Error('useSession outside SessionProvider');
  return ctx;
}

/** Fetches a workspace-scoped resource; path is relative to /workspaces/:id. */
export function useWsApi<T>(path: string | null, deps: unknown[] = [], pollMs?: number) {
  const { workspaceId } = useSession();
  const [data, setData] = useState<T | undefined>();
  const [error, setError] = useState<ApiError | null>(null);
  const [loading, setLoading] = useState(true);
  const mounted = useRef(true);

  const load = useCallback(async () => {
    if (!workspaceId || path === null) return;
    try {
      const d = await api<T>(`/workspaces/${workspaceId}${path}`);
      if (mounted.current) {
        setData(d);
        setError(null);
      }
    } catch (e) {
      if (mounted.current) setError(e as ApiError);
    } finally {
      if (mounted.current) setLoading(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workspaceId, path, ...deps]);

  useEffect(() => {
    mounted.current = true;
    setLoading(true);
    load();
    const t = pollMs ? setInterval(load, pollMs) : undefined;
    return () => {
      mounted.current = false;
      if (t) clearInterval(t);
    };
  }, [load, pollMs]);

  return { data, error, loading, reload: load, setData };
}

export function wsPath(workspaceId: string | null, path: string): string {
  return `/workspaces/${workspaceId}${path}`;
}
