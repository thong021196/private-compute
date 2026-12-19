import type { Actor, Ctx, Role } from '../contracts';
import { AppError } from '../errors';

export type UserActor = Extract<Actor, { type: 'user' }>;

export const isAdmin = (role: Role): boolean => role === 'owner' || role === 'admin';
export const isStaff = (role: Role): boolean => role === 'owner' || role === 'admin' || role === 'support';

/** The acting org for tenant-scoped actors. */
export function orgOf(ctx: Ctx): string {
  const a = ctx.actor;
  if (a.type === 'user' || a.type === 'agent' || a.type === 'host') return a.orgId;
  throw new AppError('FORBIDDEN', 'Tenant context required');
}

export function userOf(ctx: Ctx): UserActor {
  if (ctx.actor.type !== 'user') throw new AppError('FORBIDDEN', 'User context required');
  return ctx.actor;
}

/** Requires a user actor whose role is one of `roles`. */
export function requireRole(ctx: Ctx, ...roles: Role[]): UserActor {
  const u = userOf(ctx);
  if (!roles.includes(u.role)) throw new AppError('FORBIDDEN', `Requires role: ${roles.join(' | ')}`);
  return u;
}

export const requireAdmin = (ctx: Ctx): UserActor => requireRole(ctx, 'owner', 'admin');
export const requireStaff = (ctx: Ctx): UserActor => requireRole(ctx, 'owner', 'admin', 'support');

export const nowOf = (ctx: { now?: () => Date }): Date => (ctx.now ? ctx.now() : new Date());
