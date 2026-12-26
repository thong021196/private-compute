import { machines } from '@pc/core';
import { handler } from '@/lib/api';

export const GET = handler(async ({ ctx }) => ({ items: await machines.listTemplates(ctx) }));
