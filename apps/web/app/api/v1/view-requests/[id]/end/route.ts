import { machines } from '@pc/core';
import { handler } from '@/lib/api';

export const POST = handler(async ({ ctx, params }) => {
  await machines.endView(ctx, params.id ?? '');
  return { ok: true };
});
