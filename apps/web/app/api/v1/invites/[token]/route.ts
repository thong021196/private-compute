import { members } from '@pc/core';
import { handler } from '@/lib/api';

/** Public invite landing data (org name, inviter, status). The token itself is the secret. */
export const GET = handler({ auth: 'none' }, ({ db, params }) => members.previewInvite(db, params.token ?? ''));
