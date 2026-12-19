import { machines } from '@pc/core';
import { z } from 'zod';
import { handler } from '@/lib/api';

export const GET = handler(({ ctx, params }) => machines.getMachine(ctx, params.id ?? ''));

export const PATCH = handler({ body: z.strictObject({ name: z.string().max(120) }) }, ({ ctx, params, body }) =>
  machines.rename(ctx, params.id ?? '', body.name),
);

/** Irreversible: the machine name must be typed to confirm. */
export const DELETE = handler({ body: z.object({ confirmName: z.string().max(200) }) }, ({ ctx, params, body }) =>
  machines.remove(ctx, params.id ?? '', body.confirmName),
);
