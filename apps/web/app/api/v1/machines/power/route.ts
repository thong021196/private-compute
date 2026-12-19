import { machines } from '@pc/core';
import { z } from 'zod';
import { handler } from '@/lib/api';

export const POST = handler(
  {
    body: z.object({
      machineIds: z.array(z.string().max(64)).min(1).max(100),
      action: z.enum(['start', 'stop', 'restart']),
    }),
  },
  ({ ctx, body }) => machines.power(ctx, body.machineIds, body.action),
);
