import { hosts } from '@pc/core';
import { handler } from '@/lib/api';

/** Has the PC of this code connected yet? `{ machine, expired }` */
export const GET = handler(async ({ ctx, params }) => hosts.pcCodeStatus(ctx, params.id ?? ''));
