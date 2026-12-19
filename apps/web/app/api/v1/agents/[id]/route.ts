import { agents } from '@pc/core';
import { handler } from '@/lib/api';

export const GET = handler(({ ctx, params }) => agents.getAgent(ctx, params.id ?? ''));
