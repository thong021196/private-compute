import { scim } from '@pc/core';
import { scimHandler, scimReply } from '@/lib/api';

export const GET = scimHandler(({ db, orgId, params }) => scim.getUser(db, orgId, params.id ?? ''));

export const PUT = scimHandler(({ db, orgId, params, body, ip }) =>
  scim.replaceUser(db, orgId, params.id ?? '', body, { ip }),
);

/** PatchOp: `active` (false → offboard keep_off, true → reopen), names, externalId. */
export const PATCH = scimHandler(({ db, orgId, params, body, ip }) =>
  scim.patchUser(db, orgId, params.id ?? '', body, { ip }),
);

/** Suspends the member (offboard keep_off); 204. */
export const DELETE = scimHandler(async ({ db, orgId, params, ip }) => {
  await scim.deleteUser(db, orgId, params.id ?? '', { ip });
  return scimReply(204, null);
});
