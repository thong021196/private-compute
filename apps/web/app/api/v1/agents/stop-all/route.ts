import { agents } from '@pc/core';
import { handler } from '@/lib/api';

/** Emergency stop for every AI agent in the organisation. */
export const POST = handler(({ ctx }) => agents.stopAll(ctx));
