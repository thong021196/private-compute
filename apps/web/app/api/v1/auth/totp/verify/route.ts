import { auth } from '@pc/core';
import { z } from 'zod';
import { handler, reply } from '@/lib/api';

/** Second step with the authenticator app; completing MFA rotates the session id (new cookie). */
export const POST = handler(
  { auth: 'session', body: z.object({ code: z.string().max(12) }) },
  async ({ db, session, body }) => {
    const { sessionToken, ...out } = await auth.verifyTotp(db, session.token, body.code, { rotate: true });
    return reply(out, sessionToken ? { setSession: sessionToken } : {});
  },
);
