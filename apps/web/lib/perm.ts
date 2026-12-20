'use client';

import { hasPermission, type Permission } from '@modelforge/shared';
import { useSession } from './hooks';

/** UI-only permission check; the API enforces the same rules server-side. */
export function useCan(): (p: Permission) => boolean {
  const { role } = useSession();
  return (p) => (role ? hasPermission(role, p) : false);
}
