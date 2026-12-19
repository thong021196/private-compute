import { orgs } from '@pc/core';
import { z } from 'zod';
import { handler } from '@/lib/api';

export const GET = handler(({ ctx }) => orgs.getOrg(ctx));

export const PATCH = handler(
  {
    body: z.strictObject({
      name: z.string().max(120).optional(),
      slug: z.string().max(60).optional(),
      locale: z.enum(['en', 'vi']).optional(),
      timezone: z.string().max(64).optional(),
    }),
  },
  ({ ctx, body }) => orgs.updateOrg(ctx, body),
);

/** Deletes the organisation (owner only); the exact name must be typed. */
export const DELETE = handler({ body: z.object({ confirmName: z.string().max(200) }) }, async ({ ctx, body }) => {
  await orgs.deleteOrg(ctx, body.confirmName);
  return { ok: true };
});
