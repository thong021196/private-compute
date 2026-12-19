import { machines } from '@pc/core';
import { z } from 'zod';
import { handler, reply } from '@/lib/api';

export const POST = handler(
  { body: z.object({ mode: z.enum(['view', 'control']).default('view'), reason: z.string().max(300).default('') }) },
  async ({ ctx, params, body }) => reply(await machines.requestView(ctx, params.id ?? '', body), { status: 201 }),
);
