import { auth, machines, orgs } from '@pc/core';
import { handler } from '@/lib/api';

/**
 * Signed-in user, MFA state, orgs, current org + role and pending view requests (works before MFA).
 * Additive: `network` ({ from, allowed } — desktops open only from office networks when restricted) and
 * `session.authMethod` / `session.pinnedOrgId` (SSO sessions only list their own organisation).
 */
export const GET = handler({ auth: 'session' }, async ({ db, session, ip }) => {
  const who = await auth.whoami(db, session.token);
  const base = {
    ...who,
    orgs: [] as Awaited<ReturnType<typeof orgs.listMyOrgs>>,
    org: null as unknown,
    role: null as string | null,
    pendingViewRequests: [] as unknown[],
    network: null as { from: string; allowed: boolean } | null,
  };
  if (!session.mfaPassed) return base;
  const pinned = who.session.pinnedOrgId;
  const onlyPinned = (list: Awaited<ReturnType<typeof orgs.listMyOrgs>>) =>
    pinned ? list.filter((o) => o.id === pinned) : list;
  if (session.orgId) {
    try {
      const ctx = await auth.ctxFromSession(db, session.token, ip);
      // One query for org + my orgs (orgs.shell) next to the pending view requests.
      const [shell, pending] = await Promise.all([orgs.shell(ctx), machines.listPendingViewRequestsForMe(ctx)]);
      base.orgs = onlyPinned(shell.orgs);
      base.org = shell.org;
      base.role = ctx.actor.type === 'user' ? ctx.actor.role : null;
      base.pendingViewRequests = pending;
      base.network = ctx.network ?? null;
      return base;
    } catch {
      // Membership gone / org deleted: the client routes to the org picker.
    }
  }
  base.orgs = onlyPinned(await orgs.listMyOrgs(db, session.userId));
  return base;
});
