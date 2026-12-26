import { machines } from '@pc/core';
import { z } from 'zod';
import { handler } from '@/lib/api';

/**
 * Short-lived (60 s) desktop grant. Employee machines of others need an accepted view request.
 * `mode`: 'view' asks for a read-only grant (live view), 'control' for taking control.
 * `askSignIn`: the saved account of a created computer did not work, the person will type one.
 */
export const POST = handler(
  {
    body: z.object({
      viewRequestId: z.string().max(64).optional(),
      mode: z.enum(['view', 'control']).optional(),
      askSignIn: z.boolean().optional(),
    }),
  },
  ({ ctx, params, body }) => machines.grantDesktop(ctx, params.id ?? '', body),
);
