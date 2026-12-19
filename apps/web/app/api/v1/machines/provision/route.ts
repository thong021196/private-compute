import { machines } from '@pc/core';
import { z } from 'zod';
import { handler, reply } from '@/lib/api';

const target = z.discriminatedUnion('type', [
  z.object({ type: z.literal('user'), userId: z.string().max(64) }),
  z.object({ type: z.literal('group'), groupId: z.string().max(64) }),
  z.object({ type: z.literal('shared'), name: z.string().max(120), userIds: z.array(z.string().max(64)).max(200) }),
  z.object({ type: z.literal('agent'), agentId: z.string().max(64).optional(), name: z.string().max(120).optional() }),
]);

export const POST = handler(
  {
    body: z.object({
      target,
      templateId: z.string().max(64),
      size: z.enum(['small', 'medium', 'large']),
      hostId: z.string().max(64),
    }),
  },
  async ({ ctx, body }) => reply(await machines.provision(ctx, body), { status: 201 }),
);
