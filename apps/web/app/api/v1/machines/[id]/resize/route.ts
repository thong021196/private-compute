import { machines } from '@pc/core';
import { z } from 'zod';
import { handler } from '@/lib/api';

export const POST = handler(
  { body: z.object({ size: z.enum(['small', 'medium', 'medium_plus', 'large']) }) },
  ({ ctx, params, body }) => machines.resize(ctx, params.id ?? '', body.size),
);
