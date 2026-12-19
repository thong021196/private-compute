import { restores } from '@pc/core';
import { z } from 'zod';
import { handler } from '@/lib/api';

/** One folder of a backup (the host agent reads the archive). `path` '/' lists the drives. */
export const GET = handler({ query: z.object({ path: z.string().max(4096).optional() }) }, ({ ctx, params, query }) =>
  restores.browseBackup(ctx, params.id ?? '', params.backupId ?? '', query.path ?? '/'),
);
