import { agents } from '@pc/core';
import { handler } from '@/lib/api';

export const POST = handler(({ ctx, params }) => agents.rotateToken(ctx, params.id ?? ''));
