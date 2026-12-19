import { auth, env } from '@pc/core';
import { z } from 'zod';
import { handler, reply } from '@/lib/api';

/** Registers a passkey; when this completes MFA (first factor setup) the session id is rotated (new cookie). */
export const POST = handler(
  { auth: 'session', body: z.object({ response: z.record(z.string(), z.unknown()) }) },
  async ({ db, session, body }) => {
    const { sessionToken, ...out } = await auth.passkeyRegistrationVerify(
      db,
      session.token,
      body.response,
      env.rpId,
      new URL(env.appUrl).origin,
      { rotate: true },
    );
    return reply(out, sessionToken ? { setSession: sessionToken } : {});
  },
);
