import { machines } from '@pc/core';
import { z } from 'zod';
import { handler, reply } from '@/lib/api';

export const POST = handler(
  {
    body: z.object({
      name: z.string().max(120),
      hostname: z.string().max(253),
      os: z.string().max(120),
      cpu: z.string().max(200).default(''),
      ramMb: z.number().int().min(0),
      location: z.string().max(200).optional(),
    }),
  },
  async ({ ctx, body }) => reply(await machines.addPhysical(ctx, body), { status: 201 }),
);
