import { agents } from '@pc/core';
import { z } from 'zod';
import { handler, listQuery, qBool, reply } from '@/lib/api';

export const GET = handler(
  {
    query: listQuery.extend({
      status: z.enum(['active', 'not_active']).optional(),
      onEmployeeMachine: qBool.optional(),
      ownerUserId: z.string().max(64).optional(),
    }),
  },
  ({ ctx, query }) => agents.listAgents(ctx, query),
);

/** Creates an AI agent. The MCP token is returned once and never stored in clear. */
export const POST = handler(
  {
    body: z.object({
      name: z.string().max(120),
      tool: z.string().max(80),
      ownerUserId: z.string().max(64),
      placement: z.enum(['new_machine', 'connect_only', 'employee_machine']),
      machineId: z.string().max(64).optional(),
      hostId: z.string().max(64).optional(),
      templateId: z.string().max(64).optional(),
      size: z.enum(['small', 'medium', 'large']).optional(),
      task: z.string().max(300).optional(),
      scopes: z.record(z.string(), z.unknown()).optional(),
    }),
  },
  async ({ ctx, body }) =>
    reply(await agents.createAgent(ctx, body as Parameters<typeof agents.createAgent>[1]), { status: 201 }),
);
