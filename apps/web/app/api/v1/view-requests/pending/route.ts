import { machines } from '@pc/core';
import { handler } from '@/lib/api';

/** Screen-view requests waiting for the signed-in user's consent. */
export const GET = handler(async ({ ctx, req }) => ({
  // ?active=1 adds the viewers already accepted: the open screen always shows who is watching.
  items: await machines.listPendingViewRequestsForMe(ctx, {
    active: new URL(req.url).searchParams.get('active') === '1',
  }),
}));
