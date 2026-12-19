import { billing } from '@pc/core';
import { z } from 'zod';
import { handler } from '@/lib/api';

/** Cloud spending cap (owner only): the policy, this month's usage and estimate, alerts sent. */
export const GET = handler(({ ctx }) => billing.getCloudCap(ctx));

export const PUT = handler(
  {
    body: z.object({
      cloudCapVnd: z.number().int().min(0).max(1_000_000_000_000).nullable(),
      onCap: z.enum(['notify', 'stop_new_backups']),
    }),
  },
  ({ ctx, body }) => billing.setCloudCap(ctx, body),
);
