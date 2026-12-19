import { agents } from '@pc/core';
import { z } from 'zod';
import { handler } from '@/lib/api';

export const PATCH = handler({ body: z.record(z.string(), z.unknown()) }, ({ ctx, params, body }) =>
  agents.updateScopes(ctx, params.id ?? '', body as Parameters<typeof agents.updateScopes>[2]),
);
