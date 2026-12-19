import { hosts } from '@pc/core';
import { handler, reply } from '@/lib/api';

/** One-time code (24 h) for `pc-host register --code PCR-XXXX-XXXX-XXXX`. */
export const POST = handler(async ({ ctx }) => reply(await hosts.createRegistrationCode(ctx), { status: 201 }));
