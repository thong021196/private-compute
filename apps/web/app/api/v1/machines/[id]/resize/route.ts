import { machines, sizeSchema } from '@pc/core';
import { z } from 'zod';
import { handler } from '@/lib/api';

export const POST = handler({ body: z.object({ size: sizeSchema }) }, ({ ctx, params, body }) =>
  machines.resize(ctx, params.id ?? '', body.size),
);
