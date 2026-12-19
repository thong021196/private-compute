import { machines } from '@pc/core';
import { z } from 'zod';
import { handler } from '@/lib/api';

/** Back up now: all eligible machines, or the given ones. */
export const POST = handler(
  { body: z.object({ machineIds: z.array(z.string().max(64)).max(500).optional() }) },
  ({ ctx, body }) => machines.backupNow(ctx, body.machineIds),
);
