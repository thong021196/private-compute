import { members } from '@pc/core';
import { handler } from '@/lib/api';

/** Signed-in devices of a member in this organisation (admins, or the member themself). */
export const GET = handler(async ({ ctx, params }) => ({
  items: await members.listSessions(ctx, params.userId ?? ''),
}));

/** Sign out everywhere (this organisation). */
export const DELETE = handler(({ ctx, params }) => members.signOutEverywhere(ctx, params.userId ?? ''));
