import { agents } from '@pc/core';
import { handler } from '@/lib/api';

export const POST = handler(({ ctx }) => agents.resumeAll(ctx));
