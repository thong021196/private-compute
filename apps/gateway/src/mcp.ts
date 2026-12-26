/**
 * MCP server for AI agents: POST /v1/mcp/:agentId (Streamable HTTP, stateless, JSON responses).
 *
 * Every request authenticates the Bearer agent token; every tool call is authorised by core
 * (scopes, pause/stop, org-wide stop — audited ok/blocked) and then forwarded as an `action` to
 * the host agent that runs the agent's machine. Paths are normalised before authorisation so the
 * path that is checked is exactly the path that is executed.
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import {
  actionTarget,
  DESTRUCTIVE_TOOLS,
  normalizeAgentPath,
  TOOL_NAMES,
  type ToolName,
  toolDescriptions,
  toolShapes,
  toolTimeoutMs,
} from '@pc/protocol';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { AgentAuth, CoreAdapter } from './core-adapter';
import { ActionError, type Hub } from './hub';
import type { FailureLimiter } from './limits';
import { errInfo, type Log } from './log';
import type { Metrics } from './metrics';
import type { Peers } from './peers';

export interface McpDeps {
  core: CoreAdapter;
  hub: Hub;
  peers: Peers;
  metrics: Metrics;
  log: Log;
  actionTimeoutMs: number;
  rateLimitPerMin: number;
  version: string;
  authFailures?: FailureLimiter;
}

const PATH_TOOLS = new Set<ToolName>(['list_files', 'read_file', 'write_file', 'move_to_trash']);

const toolError = (text: string): CallToolResult => ({ isError: true, content: [{ type: 'text', text }] });

function jsonRpcError(reply: FastifyReply, status: number, code: number, message: string) {
  return reply.code(status).type('application/json').send({ jsonrpc: '2.0', error: { code, message }, id: null });
}

/** Converts a host action result into MCP content. */
export function toToolResult(tool: ToolName, data: unknown): CallToolResult {
  if (tool === 'screenshot' && data && typeof data === 'object') {
    const d = data as { data?: unknown; mimeType?: unknown };
    if (typeof d.data === 'string') {
      return {
        content: [{ type: 'image', data: d.data, mimeType: typeof d.mimeType === 'string' ? d.mimeType : 'image/png' }],
      };
    }
  }
  if (
    tool === 'read_file' &&
    data &&
    typeof data === 'object' &&
    typeof (data as { content?: unknown }).content === 'string'
  ) {
    return { content: [{ type: 'text', text: (data as { content: string }).content }] };
  }
  return { content: [{ type: 'text', text: JSON.stringify(data ?? { ok: true }, null, 2) }] };
}

class RateLimiter {
  private windows = new Map<string, { start: number; count: number }>();
  constructor(private readonly perMin: number) {}
  allow(key: string): boolean {
    const now = Date.now();
    const w = this.windows.get(key);
    if (!w || now - w.start >= 60_000) {
      this.windows.set(key, { start: now, count: 1 });
      if (this.windows.size > 50_000) {
        for (const [k, v] of this.windows) if (now - v.start >= 60_000) this.windows.delete(k);
      }
      return true;
    }
    w.count++;
    return w.count <= this.perMin;
  }
}

export async function runTool(
  d: McpDeps,
  agent: AgentAuth,
  ip: string | null,
  tool: ToolName,
  rawArgs: Record<string, unknown>,
): Promise<CallToolResult> {
  const args = { ...rawArgs };
  let pathError: string | null = null;
  if (PATH_TOOLS.has(tool)) {
    try {
      args.path = normalizeAgentPath(String(args.path)).path;
    } catch (e) {
      pathError = (e as Error).message;
    }
  }
  const outcome = (result: string) =>
    d.metrics.inc('pc_gateway_mcp_tool_calls_total', 'MCP tool calls', { tool, result });
  let decision: { allowed: boolean; reason?: string };
  try {
    decision = await d.core.authorizeAction(agent, { tool, ...actionTarget(tool, args) }, ip);
  } catch (e) {
    d.log.error({ ...errInfo(e), agentId: agent.agentId, tool }, 'authorizeAction failed');
    outcome('error');
    return toolError('Could not check permissions right now. Try again.');
  }
  if (!decision.allowed || pathError) {
    outcome('blocked');
    return toolError(`Blocked: ${pathError ?? decision.reason ?? 'not allowed by this agent’s permissions'}`);
  }
  // Defence in depth: never act for a paused or stopped agent, whatever the decision said.
  if (agent.status === 'paused' || agent.status === 'stopped') {
    outcome('blocked');
    return toolError(`Blocked: this agent is ${agent.status}.`);
  }
  if (!agent.machineId) {
    outcome('error');
    return toolError('This agent has no machine yet. Attach it to a machine first.');
  }
  const loc = await d.core.locateMachine(agent.orgId, agent.machineId);
  if (!loc?.hostId || !loc.externalRef) {
    outcome('error');
    return toolError('The machine is not ready yet.');
  }
  if (loc.status !== 'running') {
    outcome('error');
    return toolError(`The machine is ${loc.status}. Start it first.`);
  }
  try {
    const res = await d.hub.request(
      loc.hostId,
      loc.externalRef,
      tool,
      args,
      toolTimeoutMs(tool, args, d.actionTimeoutMs),
    );
    if (!res.ok) {
      outcome('failed');
      return toolError(res.error ?? 'The action failed on the machine.');
    }
    outcome('ok');
    return toToolResult(tool, res.data);
  } catch (e) {
    outcome(e instanceof ActionError ? e.code.toLowerCase() : 'error');
    return toolError(e instanceof ActionError ? e.message : 'The action failed.');
  }
}

export function buildMcpServer(d: McpDeps, agent: AgentAuth, ip: string | null): McpServer {
  const server = new McpServer(
    { name: 'private-compute', version: d.version },
    {
      instructions:
        'Tools act on your own compute.kong.ltd machine. File and web access is limited to the folders and sites your owner allowed; blocked calls return an error with the reason.',
    },
  );
  for (const tool of TOOL_NAMES) {
    server.registerTool(
      tool,
      {
        description: toolDescriptions[tool],
        inputSchema: toolShapes[tool],
        annotations: {
          destructiveHint: DESTRUCTIVE_TOOLS.has(tool),
          readOnlyHint: ['screenshot', 'list_files', 'read_file'].includes(tool),
          openWorldHint: tool === 'open_url',
        },
      },
      // biome-ignore lint/suspicious/noExplicitAny: args are validated by the SDK against toolShapes[tool]
      (async (args: any) => runTool(d, agent, ip, tool, (args ?? {}) as Record<string, unknown>)) as never,
    );
  }
  return server;
}

export function registerMcpRoutes(app: FastifyInstance, d: McpDeps): void {
  const limiter = new RateLimiter(d.rateLimitPerMin);

  const authenticate = async (req: FastifyRequest<{ Params: { agentId: string } }>, reply: FastifyReply) => {
    const header = req.headers.authorization ?? '';
    const token = /^Bearer\s+(.+)$/i.exec(header)?.[1]?.trim();
    reply.header('WWW-Authenticate', 'Bearer realm="private-compute"');
    const ipKey = req.ip ?? 'unknown';
    if (d.authFailures?.blocked(ipKey)) {
      reply.header('Retry-After', '60');
      jsonRpcError(reply, 429, -32029, 'Too many failed attempts');
      return null;
    }
    if (!token) {
      d.authFailures?.fail(ipKey);
      jsonRpcError(reply, 401, -32001, 'Missing agent token');
      return null;
    }
    let agent: AgentAuth | null;
    try {
      agent = await d.core.authenticateAgent(token);
    } catch (e) {
      d.log.error(errInfo(e), 'authenticateAgent failed');
      jsonRpcError(reply, 503, -32603, 'Temporarily unavailable');
      return null;
    }
    if (!agent || agent.agentId !== req.params.agentId) {
      d.authFailures?.fail(ipKey);
      d.metrics.inc('pc_gateway_mcp_auth_failures_total', 'MCP requests with an invalid agent token');
      jsonRpcError(reply, 401, -32001, 'Invalid agent token');
      return null;
    }
    if (!limiter.allow(agent.agentId)) {
      reply.header('Retry-After', '60');
      jsonRpcError(reply, 429, -32029, 'Too many requests');
      return null;
    }
    return agent;
  };

  app.route<{ Params: { agentId: string } }>({
    method: ['GET', 'POST', 'DELETE'],
    url: '/v1/mcp/:agentId',
    bodyLimit: 4 * 1024 * 1024,
    onRequest: (req, reply) => d.peers.passOn({ agentId: req.params.agentId }, req, reply),
    handler: async (req, reply) => {
      d.metrics.inc('pc_gateway_mcp_requests_total', 'MCP HTTP requests', { method: req.method });
      const agent = await authenticate(req, reply);
      if (!agent) return reply;
      if (req.method !== 'POST') {
        // Stateless server: no standalone SSE stream and no sessions to delete.
        reply.header('Allow', 'POST');
        return jsonRpcError(reply, 405, -32000, 'Method not allowed: this server is stateless, use POST');
      }
      const server = buildMcpServer(d, agent, req.ip ?? null);
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      reply.hijack();
      reply.raw.on('close', () => {
        void transport.close();
        void server.close();
      });
      try {
        await server.connect(transport);
        await transport.handleRequest(req.raw, reply.raw, req.body);
      } catch (e) {
        d.log.error({ ...errInfo(e), agentId: agent.agentId }, 'MCP request failed');
        if (!reply.raw.headersSent) {
          reply.raw.writeHead(500, { 'content-type': 'application/json' });
          reply.raw.end(
            JSON.stringify({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal error' }, id: null }),
          );
        }
      }
      return reply;
    },
  });
}
