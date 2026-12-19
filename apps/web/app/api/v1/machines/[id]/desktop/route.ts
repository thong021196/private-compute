import { machines } from '@pc/core';
import { z } from 'zod';
import { handler } from '@/lib/api';

/** Short-lived (60 s) desktop grant. Employee machines of others need an accepted view request. */
export const POST = handler(
  { body: z.object({ viewRequestId: z.string().max(64).optional() }) },
  ({ ctx, params, body }) =>
    machines.grantDesktop(ctx, params.id ?? '', body.viewRequestId ? { viewRequestId: body.viewRequestId } : undefined),
);
