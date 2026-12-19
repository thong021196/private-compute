import { auth } from '@pc/core';
import { z } from 'zod';
import { handler, reply } from '@/lib/api';

/** Verifies the emailed code and sets the (pre-MFA) session cookie. */
export const POST = handler(
  {
    auth: 'none',
    body: z.object({
      email: z.string().max(254),
      code: z.string().max(12),
      name: z.string().max(100).optional(),
      locale: z.enum(['en', 'vi']).optional(),
    }),
  },
  async ({ db, body, ip, userAgent }) => {
    const r = await auth.verifyEmailCode(db, { ...body, ip: ip ?? undefined, userAgent: userAgent ?? undefined });
    return reply(
      { userId: r.userId, isNew: r.isNew, needsMfaSetup: r.needsMfaSetup, mfaPassed: false },
      { setSession: r.sessionToken },
    );
  },
);
