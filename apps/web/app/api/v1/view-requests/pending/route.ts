import { machines } from '@pc/core';
import { handler } from '@/lib/api';

/** Screen-view requests waiting for the signed-in user's consent. */
export const GET = handler(async ({ ctx }) => ({ items: await machines.listPendingViewRequestsForMe(ctx) }));
