import { AppError, ipInCidrs, orgs } from '@pc/core';
import { handler } from '@/lib/api';

/**
 * Network policy helper for Settings → Session (owner/admin): the caller's address as the server sees it and whether
 * it is inside the office networks, so the UI can offer "Add my current network" and warn before restricting.
 */
export const GET = handler(async ({ ctx, ip }) => {
  if (ctx.actor.type !== 'user' || (ctx.actor.role !== 'owner' && ctx.actor.role !== 'admin')) {
    throw new AppError('FORBIDDEN', 'Requires role: owner | admin');
  }
  const { session } = (await orgs.getOrg(ctx)).policies;
  return {
    ip,
    from: session.from,
    officeCidrs: session.officeCidrs,
    inOffice: ipInCidrs(ip, session.officeCidrs),
    desktopAllowed: session.from === 'anywhere' || ipInCidrs(ip, session.officeCidrs),
  };
});
