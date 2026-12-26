import { AppError, auth, orgs } from '@pc/core';
import { z } from 'zod';
import { handler, reply } from '@/lib/api';

/** Creates an organisation owned by the signed-in user and switches the session to it. */
export const POST = handler(
  {
    auth: 'mfa',
    body: z.object({
      name: z.string().max(120),
      slug: z.string().max(60).optional(),
      locale: z.enum(['en', 'vi']).optional(),
    }),
  },
  async ({ db, session, body }) => {
    const who = await auth.whoami(db, session.token);
    if (who.session.pinnedOrgId) {
      // Company-SSO sign-ins stay inside their organisation; sign in with email to create another one.
      throw new AppError('FORBIDDEN', 'This sign-in only covers the organisation of your company account', {
        reason: 'sso_session_pinned',
      });
    }
    const org = await orgs.createOrg(db, { ownerUserId: session.userId, ...body });
    // The session id was already rotated when MFA completed; the new org is owned by this user.
    await auth.switchOrg(db, session.token, org.id);
    return reply(org, { status: 201 });
  },
);
