import { sso } from '@pc/core';
import { z } from 'zod';
import { handler } from '@/lib/api';

/** Checks the DNS TXT record `_pc-verification.<domain>` → `{ domain, verified, txtName, txtValue }`. */
export const POST = handler({ body: z.object({ domain: z.string().max(253) }) }, ({ ctx, params, body }) =>
  sso.verifyDomain(ctx, params.id ?? '', body.domain),
);
