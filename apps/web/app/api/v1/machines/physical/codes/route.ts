import { hosts } from '@pc/core';
import { z } from 'zod';
import { handler, reply } from '@/lib/api';

/** One-time code (24 h) for the Windows installer. No `ownerUserId` → yourself; null → an admin assigns it later. */
export const POST = handler(
  { body: z.object({ ownerUserId: z.string().max(64).nullable().optional() }) },
  async ({ ctx, body }) => reply(await hosts.createPcCode(ctx, body), { status: 201 }),
);
