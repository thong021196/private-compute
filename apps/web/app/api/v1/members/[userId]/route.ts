import { members } from '@pc/core';
import { z } from 'zod';
import { handler } from '@/lib/api';

export const GET = handler(({ ctx, params }) => members.getMember(ctx, params.userId ?? ''));

export const PATCH = handler(
  {
    body: z.strictObject({
      role: z.enum(['owner', 'admin', 'support', 'member']).optional(),
      groupIds: z.array(z.string().max(64)).max(100).optional(),
    }),
  },
  ({ ctx, params, body }) => members.updateMember(ctx, params.userId ?? '', body),
);
