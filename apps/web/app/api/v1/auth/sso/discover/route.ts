import { sso } from '@pc/core';
import { z } from 'zod';
import { handler } from '@/lib/api';

/**
 * Login page: does this email address sign in with company SSO?
 * → `{ sso: false }` or `{ sso: true, connectionId, provider, name, orgName }`.
 */
export const POST = handler({ auth: 'none', body: z.object({ email: z.string().max(254) }) }, ({ db, body, ip }) =>
  sso.discover(db, { email: body.email, ip }),
);
