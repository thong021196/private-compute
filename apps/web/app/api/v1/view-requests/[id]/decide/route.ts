import { machines } from '@pc/core';
import { z } from 'zod';
import { handler } from '@/lib/api';

/** Only the machine's user decides. */
export const POST = handler({ body: z.object({ decision: z.enum(['accept', 'deny']) }) }, ({ ctx, params, body }) =>
  machines.decideView(ctx, params.id ?? '', body.decision),
);
