import { machines } from '@pc/core';
import { z } from 'zod';
import { handler } from '@/lib/api';

export const POST = handler(
  { body: z.object({ machineIds: z.array(z.string().max(64)).min(1).max(500) }) },
  async ({ ctx, body }) => {
    await machines.enableOffsite(ctx, body.machineIds);
    return { ok: true };
  },
);
