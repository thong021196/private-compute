import { auth } from '@pc/core';
import { z } from 'zod';
import { handler } from '@/lib/api';

export const POST = handler(
  {
    auth: 'none',
    body: z.object({ email: z.string().max(254), purpose: z.enum(['signup', 'login']).default('login') }),
  },
  ({ db, body, ip }) => auth.requestEmailCode(db, { email: body.email, purpose: body.purpose, ip: ip ?? undefined }),
);
