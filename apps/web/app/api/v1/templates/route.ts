import { machines } from '@pc/core';
import { z } from 'zod';
import { handler, reply } from '@/lib/api';

export const GET = handler(async ({ ctx }) => ({ items: await machines.listTemplates(ctx) }));

export const POST = handler(
  {
    body: z.object({
      name: z.string().max(120),
      os: z.string().max(120),
      apps: z.string().max(1000).default(''),
      forAgents: z.boolean().default(false),
      sourceRef: z.string().max(500).default(''),
    }),
  },
  async ({ ctx, body }) => reply(await machines.createTemplate(ctx, body), { status: 201 }),
);
