import { members } from '@pc/core';
import { z } from 'zod';
import { handler, listQuery } from '@/lib/api';

export const GET = handler(
  {
    query: listQuery.extend({
      role: z.enum(['owner', 'admin', 'support', 'member', 'admin_any']).optional(),
      status: z.enum(['invited', 'active', 'suspended']).optional(),
      groupId: z.string().max(64).optional(),
    }),
  },
  ({ ctx, query }) => members.listMembers(ctx, query),
);
