import { auth } from '@pc/core';
import { handler, reply } from '@/lib/api';

/** Signs the user out of every device and organisation (this one included). */
export const POST = handler({ auth: 'session' }, async ({ db, session }) => {
  const r = await auth.logoutEverywhere(db, session.token);
  return reply(r, { clearSession: true });
});
