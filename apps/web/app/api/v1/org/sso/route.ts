import { sso } from '@pc/core';
import { z } from 'zod';
import { handler, reply } from '@/lib/api';

/** SSO connections of the current organisation (owner/admin). The client secret is write-only. */
export const GET = handler(async ({ ctx }) => ({ items: await sso.listConnections(ctx) }));

export const POST = handler(
  {
    body: z.object({
      provider: z.enum(['google', 'microsoft', 'oidc']),
      name: z.string().max(200).optional(),
      issuer: z.string().max(300).optional(),
      tenantId: z.string().max(100).optional(),
      clientId: z.string().max(300),
      clientSecret: z.string().max(1024),
      allowedDomains: z.array(z.string().max(253)).max(50),
      enabled: z.boolean().optional(),
      jitProvision: z.boolean().optional(),
    }),
  },
  async ({ ctx, body }) => reply(await sso.createConnection(ctx, body), { status: 201 }),
);
