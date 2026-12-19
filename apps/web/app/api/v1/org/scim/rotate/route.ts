import { scim } from '@pc/core';
import { handler } from '@/lib/api';

/** New SCIM token (the old one stops working immediately). */
export const POST = handler(({ ctx }) => scim.rotate(ctx));
