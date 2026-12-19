import { members } from '@pc/core';
import { z } from 'zod';
import { handler } from '@/lib/api';

/** `emails` may be an array or one string separated by commas / new lines (paste from a spreadsheet). */
const emails = z
  .union([z.array(z.string().max(254)).max(200), z.string().max(20_000)])
  .transform((v) => (Array.isArray(v) ? v : v.split(/[\s,;]+/)).map((e) => e.trim()).filter(Boolean));

export const POST = handler(
  {
    body: z.object({
      emails,
      role: z.enum(['owner', 'admin', 'support', 'member']).default('member'),
      groupId: z.string().max(64).nullish(),
      provisionMachine: z.boolean().optional(),
    }),
  },
  ({ ctx, body }) => members.invite(ctx, body),
);
