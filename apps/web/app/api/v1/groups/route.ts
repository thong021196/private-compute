import { members } from '@pc/core';
import { z } from 'zod';
import { handler, reply } from '@/lib/api';

export const GET = handler(async ({ ctx }) => ({ items: await members.listGroups(ctx) }));

export const POST = handler(
  {
    body: z.object({
      name: z.string().max(120),
      templateId: z.string().max(64).nullish(),
      autoProvision: z.boolean().optional(),
    }),
  },
  async ({ ctx, body }) => reply(await members.createGroup(ctx, body), { status: 201 }),
);
