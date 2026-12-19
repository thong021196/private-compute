import { machines } from '@pc/core';
import { handler } from '@/lib/api';

export const GET = handler(({ ctx, params }) => machines.getViewRequest(ctx, params.id ?? ''));
