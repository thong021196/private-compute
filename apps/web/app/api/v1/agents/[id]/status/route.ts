import { agents } from '@pc/core';
import { z } from 'zod';
import { handler } from '@/lib/api';

export const POST = handler(
  { body: z.object({ status: z.enum(['active', 'paused', 'stopped']) }) },
  ({ ctx, params, body }) => agents.setStatus(ctx, params.id ?? '', body.status),
);
