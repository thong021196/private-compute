import { hosts } from '@pc/core';
import { z } from 'zod';
import { handler } from '@/lib/api';

export const GET = handler(({ ctx, params }) => hosts.getHost(ctx, params.id ?? ''));

export const PATCH = handler(
  { body: z.strictObject({ name: z.string().max(120).optional(), location: z.string().max(200).optional() }) },
  ({ ctx, params, body }) => hosts.updateHost(ctx, params.id ?? '', body),
);

export const DELETE = handler(async ({ ctx, params }) => {
  await hosts.removeHost(ctx, params.id ?? '');
  return { ok: true };
});
