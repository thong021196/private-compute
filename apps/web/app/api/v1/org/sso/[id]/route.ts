import { sso } from '@pc/core';
import { z } from 'zod';
import { handler } from '@/lib/api';

export const PATCH = handler(
  {
    body: z.object({
      name: z.string().max(200).optional(),
      issuer: z.string().max(300).optional(),
      tenantId: z.string().max(100).optional(),
      clientId: z.string().max(300).optional(),
      clientSecret: z.string().max(1024).optional(),
      allowedDomains: z.array(z.string().max(253)).max(50).optional(),
      enabled: z.boolean().optional(),
      jitProvision: z.boolean().optional(),
    }),
  },
  ({ ctx, params, body }) => sso.updateConnection(ctx, params.id ?? '', body),
);

export const DELETE = handler(async ({ ctx, params }) => {
  await sso.deleteConnection(ctx, params.id ?? '');
  return { ok: true };
});
