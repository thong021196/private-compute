import { AppError, auth, members } from '@pc/core';
import { z } from 'zod';
import { handler } from '@/lib/api';

/** Accepts an invitation for the signed-in user (email must match) and switches the session to that org. */
export const POST = handler(
  { auth: 'mfa', body: z.object({ token: z.string().max(200) }) },
  async ({ db, session, body }) => {
    const who = await auth.whoami(db, session.token);
    if (who.session.pinnedOrgId) {
      const preview = await members.previewInvite(db, body.token);
      if (preview.orgId !== who.session.pinnedOrgId) {
        throw new AppError('FORBIDDEN', 'This sign-in only covers the organisation of your company account', {
          reason: 'sso_session_pinned',
        });
      }
    }
    const r = await members.acceptInvite(db, { token: body.token, userId: session.userId });
    await auth.switchOrg(db, session.token, r.orgId);
    return r;
  },
);
