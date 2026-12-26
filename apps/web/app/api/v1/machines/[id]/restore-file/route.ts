import { restores } from '@pc/core';
import { z } from 'zod';
import { handler, reply } from '@/lib/api';

/** Restore one file or folder from a backup into a new "Restored <date>" folder next to it (never overwrites). */
export const POST = handler(
  {
    body: z.object({
      backupId: z.string().max(64),
      path: z.string().min(1).max(4096),
      targetMachineId: z.string().max(64).optional(),
    }),
  },
  async ({ ctx, params, body }) => reply(await restores.restoreFile(ctx, params.id ?? '', body), { status: 201 }),
);
