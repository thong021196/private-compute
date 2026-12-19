import { auth, env } from '@pc/core';
import { handler } from '@/lib/api';

export const POST = handler({ auth: 'session' }, ({ db, session }) =>
  auth.passkeyRegistrationOptions(db, session.userId, env.rpId, new URL(env.appUrl).origin),
);
