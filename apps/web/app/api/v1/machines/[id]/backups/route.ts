import { machines } from '@pc/core';
import { handler } from '@/lib/api';

export const GET = handler(async ({ ctx, params }) => ({ items: await machines.listBackups(ctx, params.id ?? '') }));
