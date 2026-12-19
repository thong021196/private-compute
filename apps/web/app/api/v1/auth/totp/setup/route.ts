import { auth } from '@pc/core';
import { handler } from '@/lib/api';

export const POST = handler({ auth: 'session' }, ({ db, session }) => auth.beginTotpSetup(db, session.userId));
