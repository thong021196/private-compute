import { restores } from '@pc/core';
import { z } from 'zod';
import { handler } from '@/lib/api';

/** Servers that could hold a restored copy of this machine (free RAM/disk, where the backup is). */
export const GET = handler(
  { query: z.object({ backupId: z.string().max(64).optional() }) },
  async ({ ctx, params, query }) => ({
    items: await restores.restoreTargets(ctx, params.id ?? '', query.backupId),
  }),
);
