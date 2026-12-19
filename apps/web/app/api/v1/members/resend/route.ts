import { members } from '@pc/core';
import { z } from 'zod';
import { handler } from '@/lib/api';

export const POST = handler({ body: z.object({ email: z.string().max(254) }) }, async ({ ctx, body }) => {
  await members.resendInvite(ctx, body.email);
  return { ok: true };
});
