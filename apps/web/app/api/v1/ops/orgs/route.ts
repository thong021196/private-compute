import { operator } from '@pc/core';
import { z } from 'zod';
import { handler, listQuery } from '@/lib/api';

export const GET = handler(
  { auth: 'operator', query: listQuery.extend({ filter: z.enum(['issue', 'old_agent', 'trial']).optional() }) },
  ({ ctx, query }) => operator.listOrgs(ctx, query),
);
