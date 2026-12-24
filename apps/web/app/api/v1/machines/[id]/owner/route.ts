import { machines } from '@pc/core';
import { z } from 'zod';
import { handler } from '@/lib/api';

/** Office PCs: who uses this computer (null → nobody yet). */
export const PUT = handler({ body: z.object({ userId: z.string().max(64).nullable() }) }, ({ ctx, params, body }) =>
  machines.assignOwner(ctx, params.id ?? '', body.userId),
);
