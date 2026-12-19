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
  const mine = await orgs.listMyOrgs(db, session.userId);
  base.orgs = who.session.pinnedOrgId ? mine.filter((o) => o.id === who.session.pinnedOrgId) : mine;
  if (!session.orgId) return base;
  try {
    const ctx = await auth.ctxFromSession(db, session.token, ip);
    const [org, pending] = await Promise.all([orgs.getOrg(ctx), machines.listPendingViewRequestsForMe(ctx)]);
    base.org = org;
    base.role = ctx.actor.type === 'user' ? ctx.actor.role : null;
    base.pendingViewRequests = pending;
    base.network = ctx.network ?? null;
  } catch {
    // Membership gone / org deleted: the client routes to the org picker.
  }
  return base;
});
