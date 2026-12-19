import { auth, env } from '@pc/core';
import { z } from 'zod';
import { handler, reply } from '@/lib/api';

/** Passwordless sign-in with a passkey (counts as MFA). Sets the session cookie. */
export const POST = handler(
  { auth: 'none', body: z.object({ email: z.string().max(254), response: z.record(z.string(), z.unknown()) }) },
  async ({ db, body, ip, userAgent }) => {
    const r = await auth.passkeyAuthVerify(db, body.email, body.response, env.rpId, new URL(env.appUrl).origin, {
      ip: ip ?? undefined,
      userAgent: userAgent ?? undefined,
    });
    return reply({ userId: r.userId, mfaPassed: true }, { setSession: r.sessionToken });
  },
);
