import { auth, env } from '@pc/core';
import { z } from 'zod';
import { handler } from '@/lib/api';

export const POST = handler({ auth: 'none', body: z.object({ email: z.string().max(254) }) }, ({ db, body }) =>
  auth.passkeyAuthOptions(db, body.email, env.rpId),
);
