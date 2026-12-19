import { orgs } from '@pc/core';
import { z } from 'zod';
import { handler } from '@/lib/api';

/** Owner transfers ownership to an active member (the old owner becomes admin). */
export const POST = handler({ body: z.object({ userId: z.string().min(1).max(64) }) }, async ({ ctx, body }) => {
  await orgs.transferOwnership(ctx, body.userId);
  return { ok: true };
});
