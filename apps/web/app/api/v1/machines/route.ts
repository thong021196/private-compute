import { machines } from '@pc/core';
import { z } from 'zod';
import { handler, listQuery, qBool } from '@/lib/api';

export const GET = handler(
  {
    query: listQuery.extend({
      kind: z.enum(['employee', 'shared', 'agent', 'physical']).optional(),
      status: z.enum(['creating', 'running', 'stopped', 'error', 'deleting']).optional(),
      hostId: z.string().max(64).optional(),
      ownerUserId: z.string().max(64).optional(),
      mine: qBool.optional(),
    }),
  },
  ({ ctx, query }) => machines.listMachines(ctx, query),
);
