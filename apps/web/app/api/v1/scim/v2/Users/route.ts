import { scim, scimBaseUrl } from '@pc/core';
import { scimHandler, scimReply } from '@/lib/api';

/** SCIM 2.0 Users: `GET ?filter=userName eq "a@b.c"&startIndex=1&count=100`, `POST` create. */
export const GET = scimHandler(({ db, orgId, query }) =>
  scim.listUsers(db, orgId, { filter: query.filter, startIndex: query.startIndex, count: query.count }),
);

export const POST = scimHandler(async ({ db, orgId, body, ip }) => {
  const user = await scim.createUser(db, orgId, body, { ip });
  return scimReply(201, user, { location: `${scimBaseUrl()}/Users/${user.id}` });
});
