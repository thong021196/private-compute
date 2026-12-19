import { members } from '@pc/core';
import { handler } from '@/lib/api';

export const POST = handler(async ({ ctx, params }) => {
  await members.reactivate(ctx, params.userId ?? '');
  return { ok: true };
});
