import { auth } from '@pc/core';
import { z } from 'zod';
import { handler, reply } from '@/lib/api';

/** Switches the session's organisation (a privilege change: the session id is rotated). */
export const POST = handler(
  { auth: 'mfa', body: z.object({ orgId: z.string().min(1).max(64) }) },
  async ({ db, session, body }) => {
    const { sessionToken } = await auth.switchOrg(db, session.token, body.orgId, { rotate: true });
    return reply({ ok: true, orgId: body.orgId }, sessionToken ? { setSession: sessionToken } : {});
  },
);
