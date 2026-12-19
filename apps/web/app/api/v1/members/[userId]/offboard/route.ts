import { members } from '@pc/core';
import { z } from 'zod';
import { handler } from '@/lib/api';

/** What offboarding will affect (machines + agents the person owns). */
export const GET = handler(({ ctx, params }) => members.offboardPreview(ctx, params.userId ?? ''));

export const POST = handler(
  {
    body: z.object({
      machine: z.enum(['transfer', 'keep_off', 'delete_30d']),
      transferTo: z.string().max(64).optional(),
      agentsTo: z.string().max(64).nullish(),
    }),
  },
  async ({ ctx, params, body }) => {
    await members.offboard(ctx, params.userId ?? '', body);
    return { ok: true };
  },
);
