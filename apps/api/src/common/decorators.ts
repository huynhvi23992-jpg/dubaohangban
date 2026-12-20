import { createParamDecorator, ExecutionContext, SetMetadata } from '@nestjs/common';
import type { Permission, Role } from '@modelforge/shared';
import type { Request } from 'express';

export interface AuthUser {
  id: string;
  email: string;
}

export interface MembershipCtx {
  workspaceId: string;
  role: Role;
}

export type AuthedRequest = Request & { user?: AuthUser; membership?: MembershipCtx };

export const IS_PUBLIC = 'isPublic';
export const Public = () => SetMetadata(IS_PUBLIC, true);

export const PERMISSION_KEY = 'permission';
/** Requires the caller's role in `:workspaceId` to grant this permission. */
export const RequirePermission = (permission: Permission) => SetMetadata(PERMISSION_KEY, permission);

export const CurrentUser = createParamDecorator((_: unknown, ctx: ExecutionContext): AuthUser => {
  return ctx.switchToHttp().getRequest<AuthedRequest>().user as AuthUser;
});

export const CurrentMembership = createParamDecorator((_: unknown, ctx: ExecutionContext): MembershipCtx => {
  return ctx.switchToHttp().getRequest<AuthedRequest>().membership as MembershipCtx;
});
