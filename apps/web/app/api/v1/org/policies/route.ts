import { orgs } from '@pc/core';
import { z } from 'zod';
import { handler } from '@/lib/api';

export const GET = handler(async ({ ctx }) => (await orgs.getOrg(ctx)).policies);

/** Deep-partial policy patch; the service validates the merged document. */
export const PATCH = handler({ body: z.record(z.string(), z.unknown()) }, ({ ctx, body }) =>
  orgs.updatePolicies(ctx, body),
);
