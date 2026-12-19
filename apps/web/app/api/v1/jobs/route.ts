import { machines } from '@pc/core';
import { z } from 'zod';
import { handler, listQuery } from '@/lib/api';

export const GET = handler(
  {
    query: listQuery.extend({
      batchId: z.string().max(64).optional(),
      machineId: z.string().max(64).optional(),
      status: z.enum(['queued', 'running', 'succeeded', 'failed', 'cancelled']).optional(),
    }),
  },
  ({ ctx, query }) => machines.listJobs(ctx, query),
);
