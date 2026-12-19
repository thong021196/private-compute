import { auth } from '@pc/core';
import { handler, reply } from '@/lib/api';

export const POST = handler({ auth: 'none' }, async ({ db, token }) => {
  if (token) await auth.logout(db, token);
  return reply({ ok: true }, { clearSession: true });
});
