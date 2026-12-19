import { machines } from '@pc/core';
import { z } from 'zod';
import { handler } from '@/lib/api';

export const GET = handler(async ({ ctx, params }) => ({ items: await machines.getAccess(ctx, params.id ?? '') }));

/** Replaces the access list of a shared machine. */
export const PUT = handler(
  { body: z.object({ userIds: z.array(z.string().max(64)).max(500) }) },
  async ({ ctx, params, body }) => {
    await machines.setAccess(ctx, params.id ?? '', body.userIds);
    return { ok: true };
  },
);
