import { audit } from '@pc/core';
import { z } from 'zod';
import { handler, listQuery } from '@/lib/api';

export const GET = handler(
  {
    query: listQuery.extend({
      actorType: z.enum(['user', 'agent', 'system', 'host']).optional(),
      since: z.string().max(40).optional(),
      targetId: z.string().max(64).optional(),
      action: z.string().max(100).optional(),
      result: z.enum(['ok', 'blocked', 'warn', 'failed']).optional(),
    }),
  },
  ({ ctx, query }) => audit.list(ctx, query),
);
