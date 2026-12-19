import { scim } from '@pc/core';
import { handler, reply } from '@/lib/api';

/** Directory sync (SCIM) status → `{ enabled, baseUrl, tokenHint, createdAt, lastUsedAt, ssoReady }`. */
export const GET = handler(({ ctx }) => scim.getConfig(ctx));

/** Turns directory sync on (rotates when already on). `{ token, config }` — the token is shown once. */
export const POST = handler(async ({ ctx }) => reply(await scim.enable(ctx), { status: 201 }));

export const DELETE = handler(async ({ ctx }) => {
  await scim.disable(ctx);
  return { ok: true };
});
