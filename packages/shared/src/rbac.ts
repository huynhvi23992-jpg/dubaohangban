export const ROLES = ['OWNER', 'ADMIN', 'DATA_SCIENTIST', 'DEVELOPER', 'VIEWER'] as const;
export type Role = (typeof ROLES)[number];

export const PERMISSIONS = [
  'workspace:read',
  'workspace:manage',
  'workspace:delete',
  'members:manage',
  'provider:read',
  'provider:manage',
  'provider:use',
  'dataset:read',
  'dataset:write',
  'project:read',
  'project:write',
  'training:run',
  'model:read',
  'model:promote',
  'deployment:read',
  'deployment:write',
  'deployment:approve',
  'monitoring:read',
  'audit:read',
] as const;
export type Permission = (typeof PERMISSIONS)[number];

const READ_ONLY: Permission[] = [
  'workspace:read',
  'provider:read',
  'dataset:read',
  'project:read',
  'model:read',
  'deployment:read',
  'monitoring:read',
];

export const ROLE_PERMISSIONS: Record<Role, ReadonlySet<Permission>> = {
  OWNER: new Set(PERMISSIONS),
  ADMIN: new Set(PERMISSIONS.filter((p) => p !== 'workspace:delete')),
  DATA_SCIENTIST: new Set<Permission>([
    ...READ_ONLY,
    'provider:use',
    'dataset:write',
    'project:write',
    'training:run',
    'model:promote',
    'deployment:write',
  ]),
  DEVELOPER: new Set<Permission>([...READ_ONLY, 'provider:use', 'project:write', 'deployment:write']),
  VIEWER: new Set<Permission>(READ_ONLY),
};

export function hasPermission(role: Role, permission: Permission): boolean {
  return ROLE_PERMISSIONS[role].has(permission);
}

/** Higher rank = more privilege. Used to stop admins from granting roles above their own. */
export const ROLE_RANK: Record<Role, number> = {
  OWNER: 100,
  ADMIN: 80,
  DATA_SCIENTIST: 50,
  DEVELOPER: 40,
  VIEWER: 10,
};

export const ROLE_LABELS: Record<Role, string> = {
  OWNER: 'Owner',
  ADMIN: 'Admin',
  DATA_SCIENTIST: 'Data Scientist',
  DEVELOPER: 'Developer',
  VIEWER: 'Viewer',
};
