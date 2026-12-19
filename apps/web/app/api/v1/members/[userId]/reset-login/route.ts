import { members } from '@pc/core';
import { handler } from '@/lib/api';

/** Removes the member's passkeys / authenticator app so they enrol again at next sign-in. */
export const POST = handler(async ({ ctx, params }) => {
  await members.resetLogin(ctx, params.userId ?? '');
  return { ok: true };
});
