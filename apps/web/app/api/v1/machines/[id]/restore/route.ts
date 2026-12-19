import { restores } from '@pc/core';
import { z } from 'zod';
import { handler, reply } from '@/lib/api';

/** Restore a whole machine (owners/admins): in place (type the name) or as a new copy on a server with room. */
export const POST = handler(
  {
    body: z.discriminatedUnion('mode', [
      z.object({ mode: z.literal('in_place'), backupId: z.string().max(64), confirmName: z.string().max(200) }),
      z.object({
        mode: z.literal('copy'),
        backupId: z.string().max(64),
        hostId: z.string().max(64),
        name: z.string().max(120).optional(),
      }),
    ]),
  },
  async ({ ctx, params, body }) => reply(await restores.restoreMachine(ctx, params.id ?? '', body), { status: 201 }),
);
