import { sql } from 'drizzle-orm';
import { z } from 'zod';
import type { AgentDto, AgentScopes, AgentService, Ctx } from '../contracts';
import type { Db } from '../db';
import { AppError } from '../errors';
import { newId } from '../ids';
import { randomToken, sha256 } from '../lib/crypto';
import { env } from '../lib/env';
import { isUniqueViolation, notFound, parse } from '../lib/errors';
import { clampLimit, decodeCursor, keysetBefore, pageWithTotal, toPage } from '../lib/pagination';
import { isAdmin, isStaff, nowOf, orgOf, requireAdmin, userOf } from '../lib/rbac';
import { DEFAULT_SCOPES, decideAction, normalizeAgentPath } from '../lib/scope';
import { one, rows, searchWhere, where } from '../lib/sql';
import { cleanName, slugify } from '../lib/text';
import { inTx } from '../lib/tx';
import { recordAudit, writeAudit } from './audit';
import { aiCapable, linuxOs, provisionMachines, sizeSchema, smallestComfortable } from './machines';
import { loadPolicies } from './orgs';

export const AGENT_TOKEN_PREFIX = 'pc_live_';

type AgentRow = {
  id: string;
  name: string;
  slug: string;
  tool: string;
  ownerId: string;
  ownerName: string;
  machineId: string | null;
  machineName: string | null;
  onEmployeeMachine: boolean;
  status: AgentDto['status'];
  task: string;
  scopes: Partial<AgentScopes> | null;
  createdAt: Date;
  tokenCreatedAt: Date;
  _ck: string;
};

const agentColumns = sql`a.id, a.name, a.slug, a.tool, a.owner_user_id as "ownerId", u.name as "ownerName",
    a.machine_id as "machineId", m.name as "machineName", a.on_employee_machine as "onEmployeeMachine", a.status, a.task, a.scopes,
    a.created_at as "createdAt", a.token_created_at as "tokenCreatedAt", a.created_at::text as _ck`;
const agentFrom = sql`from ai_agents a join users u on u.id = a.owner_user_id left join machines m on m.id = a.machine_id`;
export const agentSelect = sql`select ${agentColumns} ${agentFrom}`;

export function readScopes(s: Partial<AgentScopes> | null | undefined): AgentScopes {
  const { folders, web, hours, screen, shell } = { ...DEFAULT_SCOPES, ...s };
  return { folders, web, hours, screen, shell };
}

export function toAgentDto(r: AgentRow): AgentDto & { tokenCreatedAt: string } {
  return {
    id: r.id,
    name: r.name,
    slug: r.slug,
    tool: r.tool,
    owner: { userId: r.ownerId, name: r.ownerName },
    machine: r.machineId ? { id: r.machineId, name: r.machineName ?? '' } : null,
    onEmployeeMachine: r.onEmployeeMachine,
    status: r.status,
    task: r.task,
    scopes: readScopes(r.scopes),
    mcpUrl: `${env.gatewayUrl}/v1/mcp/${r.id}`,
    createdAt: r.createdAt.toISOString(),
    tokenCreatedAt: r.tokenCreatedAt.toISOString(),
  };
}

const idSchema = z.string().min(1).max(64);

const folderSchema = z.object({
  path: z
    .string()
    .max(1024)
    .refine((p) => normalizeAgentPath(p) !== null, 'Use an absolute folder path like D:\\KeToan or ~/Documents'),
  mode: z.enum(['read', 'write']),
});

export const scopesPatchSchema = z.strictObject({
  folders: z.array(folderSchema).max(50).optional(),
  web: z.array(z.string().trim().min(1).max(253)).max(100).optional(),
  hours: z.enum(['always', 'office']).optional(),
  screen: z.boolean().optional(),
  shell: z.boolean().optional(),
});

function normalizeScopes(s: z.infer<typeof scopesPatchSchema>): Partial<AgentScopes> {
  const out: Partial<AgentScopes> = { ...s } as Partial<AgentScopes>;
  if (s.folders)
    out.folders = s.folders.map((f) => ({ path: normalizeAgentPath(f.path)?.norm ?? f.path, mode: f.mode }));
  if (s.web) out.web = [...new Set(s.web.map((w) => w.toLowerCase()))];
  return out;
}

async function loadAgentRow(ctx: Ctx, agentId: string): Promise<AgentRow> {
  const orgId = orgOf(ctx);
  const u = userOf(ctx);
  const r = await one<AgentRow>(
    ctx.db,
    sql`${agentSelect} where a.id = ${agentId} and a.org_id = ${orgId}
        ${isStaff(u.role) ? sql`` : sql`and a.owner_user_id = ${u.userId}`}`,
  );
  if (!r) throw notFound('Agent');
  return r;
}

async function uniqueSlug(db: Db, orgId: string, name: string): Promise<string> {
  const base = slugify(name, 40);
  const taken = new Set(
    (
      await rows<{ slug: string }>(
        db,
        sql`select slug from ai_agents where org_id = ${orgId} and (slug = ${base} or slug like ${`${base}-%`})`,
      )
    ).map((r) => r.slug),
  );
  if (!taken.has(base)) return base;
  for (let i = 2; i < 1000; i++) if (!taken.has(`${base}-${i}`)) return `${base}-${i}`;
  return `${base}-${newId('x').slice(2, 8)}`;
}

const newAgentToken = (): string => `${AGENT_TOKEN_PREFIX}${randomToken(32)}`;

export const agents: AgentService = {
  async listAgents(ctx, q) {
    const u = userOf(ctx);
    const orgId = orgOf(ctx);
    const p = parse(
      z.object({
        q: z.string().max(200).optional(),
        cursor: z.string().max(500).nullish(),
        limit: z.number().int().optional(),
        status: z.enum(['active', 'not_active']).optional(),
        onEmployeeMachine: z.boolean().optional(),
        ownerUserId: z.string().max(64).optional(),
      }),
      q ?? {},
    );
    const limit = clampLimit(p.limit);
    const cursor = decodeCursor(p.cursor);
    const filters = where(
      sql`a.org_id = ${orgId}`,
      isStaff(u.role) ? undefined : sql`a.owner_user_id = ${u.userId}`,
      p.status === 'active'
        ? sql`a.status = 'active'`
        : p.status === 'not_active'
          ? sql`a.status <> 'active'`
          : undefined,
      p.onEmployeeMachine !== undefined ? sql`a.on_employee_machine = ${p.onEmployeeMachine}` : undefined,
      p.ownerUserId ? sql`a.owner_user_id = ${p.ownerUserId}` : undefined,
      searchWhere(sql`(a.search || ' ' || u.search)`, p.q),
    );
    const { rows: fetched, total } = await pageWithTotal<AgentRow>(
      ctx.db,
      (totalColumn) =>
        sql`select ${agentColumns}, ${totalColumn} ${agentFrom}
            where ${filters} and ${keysetBefore(sql`a.created_at`, sql`a.id`, cursor) ?? sql`true`}
            order by a.created_at desc, a.id desc limit ${limit + 1}`,
      sql`select count(*)::int as n from ai_agents a join users u on u.id = a.owner_user_id where ${filters}`,
      !!cursor,
    );
    return toPage(fetched, limit, (r) => r.id, toAgentDto, total);
  },

  async countAgents(ctx) {
    const u = userOf(ctx);
    const r = await one<{ all: number; active: number; notActive: number; employee: number }>(
      ctx.db,
      sql`select count(*)::int as "all", (count(*) filter (where a.status = 'active'))::int as active,
                 (count(*) filter (where a.status <> 'active'))::int as "notActive",
                 (count(*) filter (where a.on_employee_machine))::int as employee
          from ai_agents a join users u on u.id = a.owner_user_id
          where ${where(sql`a.org_id = ${orgOf(ctx)}`, isStaff(u.role) ? undefined : sql`a.owner_user_id = ${u.userId}`)}`,
    );
    return r ?? { all: 0, active: 0, notActive: 0, employee: 0 };
  },

  async getAgent(ctx, agentId) {
    return toAgentDto(await loadAgentRow(ctx, parse(idSchema, agentId)));
  },

  async listForMachine(ctx, machineId) {
    const orgId = orgOf(ctx);
    userOf(ctx);
    const r = await rows<AgentRow>(
      ctx.db,
      sql`${agentSelect} where a.org_id = ${orgId} and a.machine_id = ${machineId} order by a.created_at`,
    );
    return r.map(toAgentDto);
  },

  async createAgent(ctx, input) {
    const u = userOf(ctx);
    const orgId = orgOf(ctx);
    const p = parse(
      z.object({
        name: z.string().transform(cleanName).pipe(z.string().min(1).max(60)),
        tool: z.string().transform(cleanName).pipe(z.string().min(1).max(40)),
        ownerUserId: idSchema,
        placement: z.enum(['new_machine', 'employee_machine']),
        machineId: idSchema.optional(),
        hostId: idSchema.optional(),
        templateId: idSchema.optional(),
        size: sizeSchema.optional(),
        task: z.string().trim().max(300).optional(),
        scopes: scopesPatchSchema.optional(),
      }),
      input,
    );
    const policies = await loadPolicies(ctx.db, orgId);
    if (!isAdmin(u.role)) {
      // Employees attach their own AI to their own machine (policy ai.employeeAttach).
      if (p.placement !== 'employee_machine' || p.ownerUserId !== u.userId)
        throw new AppError('FORBIDDEN', 'Only admins can add this kind of AI agent');
      if (!policies.ai.employeeAttach)
        throw new AppError('POLICY', 'Your company does not allow attaching your own AI', {
          policy: 'ai.employeeAttach',
        });
    }
    try {
      return await inTx(ctx, async (c) => {
        const owner = await one<{ name: string }>(
          c.db,
          sql`select u.name from memberships m join users u on u.id = m.user_id where m.org_id = ${orgId} and m.user_id = ${p.ownerUserId} and m.status = 'active'`,
        );
        if (!owner) throw notFound('Member');
        const id = newId('agt');
        const token = newAgentToken();
        const slug = await uniqueSlug(c.db, orgId, p.name);
        const scopes = { ...DEFAULT_SCOPES, ...normalizeScopes(p.scopes ?? {}) };
        let machineId: string | null = null;
        if (p.placement === 'employee_machine') {
          if (!p.machineId) throw new AppError('VALIDATION', 'Choose the machine', { field: 'machineId' });
          const m = await one<{ id: string; kind: string; os: string; ownerUserId: string | null }>(
            c.db,
            sql`select id, kind, os, owner_user_id as "ownerUserId" from machines where id = ${p.machineId} and org_id = ${orgId} for update`,
          );
          if (!m || (!isStaff(u.role) && m.ownerUserId !== u.userId)) throw notFound('Machine');
          if ((m.kind !== 'employee' && m.kind !== 'physical') || m.ownerUserId !== p.ownerUserId) {
            throw new AppError('VALIDATION', "The AI must run on its owner's own machine", { field: 'machineId' });
          }
          if (!aiCapable(m)) {
            throw new AppError('VALIDATION', 'AI agents can use Ubuntu computers only', {
              field: 'machineId',
              reason: 'needs_ubuntu',
            });
          }
          const onIt = await one<{ n: number }>(
            c.db,
            sql`select count(*)::int as n from ai_agents where machine_id = ${m.id} and status <> 'stopped'`,
          );
          if ((onIt?.n ?? 0) >= policies.ai.maxPerMachine) {
            throw new AppError('POLICY', 'This machine already has the maximum number of AI agents', {
              policy: 'ai.maxPerMachine',
              max: policies.ai.maxPerMachine,
            });
          }
          machineId = m.id;
        }
        await c.db.execute(
          sql`insert into ai_agents (id, org_id, name, slug, tool, owner_user_id, machine_id, on_employee_machine, status, task, token_hash, scopes)
              values (${id}, ${orgId}, ${p.name}, ${slug}, ${p.tool}, ${p.ownerUserId}, ${machineId}, ${p.placement === 'employee_machine'},
                      'active', ${p.task ?? ''}, ${sha256(token)}, ${JSON.stringify(scopes)}::jsonb)`,
        );
        if (p.placement === 'new_machine') {
          if (!p.hostId) throw new AppError('VALIDATION', 'Choose the server for the new machine', { field: 'hostId' });
          let templateId = p.templateId;
          if (!templateId) {
            const t = await one<{ id: string }>(
              c.db,
              sql`select t.id from templates t join host_templates ht on ht.template_id = t.id
                  where t.org_id = ${orgId} and ht.host_id = ${p.hostId} and ${linuxOs(sql`t.os`)} order by t.created_at, t.name limit 1`,
            );
            if (!t)
              throw new AppError('VALIDATION', 'This server has no Ubuntu template', {
                field: 'templateId',
                reason: 'needs_ubuntu',
              });
            templateId = t.id;
          }
          const res = await provisionMachines(c, {
            specs: [{ name: `AI-${p.name}`.slice(0, 40), kind: 'agent', ownerUserId: null, agentId: id }],
            templateId,
            size: p.size ?? (await smallestComfortable(c.db, orgId, p.hostId)),
            hostId: p.hostId,
          });
          machineId = res.machineIds[0] ?? null;
          await c.db.execute(sql`update ai_agents set machine_id = ${machineId} where id = ${id}`);
        }
        await recordAudit(c, {
          action: 'agent.create',
          targetType: 'agent',
          targetId: id,
          targetLabel: p.name,
          meta: { tool: p.tool, placement: p.placement, ownerUserId: p.ownerUserId, owner: owner.name, machineId },
        });
        const row = await one<AgentRow>(c.db, sql`${agentSelect} where a.id = ${id}`);
        if (!row) throw new AppError('INTERNAL', 'Agent missing');
        return { agent: toAgentDto(row), token };
      });
    } catch (e) {
      if (isUniqueViolation(e))
        throw new AppError('CONFLICT', 'An agent with this name already exists', { field: 'name' });
      throw e;
    }
  },

  async updateScopes(ctx, agentId, scopes) {
    requireAdmin(ctx);
    const orgId = orgOf(ctx);
    const patch = normalizeScopes(parse(scopesPatchSchema, scopes ?? {}));
    return inTx(ctx, async (c) => {
      const a = await one<{ id: string; name: string; scopes: Partial<AgentScopes> }>(
        c.db,
        sql`select id, name, scopes from ai_agents where id = ${parse(idSchema, agentId)} and org_id = ${orgId} for update`,
      );
      if (!a) throw notFound('Agent');
      const before = readScopes(a.scopes);
      const next = { ...before, ...patch };
      await c.db.execute(sql`update ai_agents set scopes = ${JSON.stringify(next)}::jsonb where id = ${a.id}`);
      await c.db.execute(
        sql`select pg_notify('pc_agents', ${JSON.stringify({ agentId: a.id, orgId, change: 'scopes' })})`,
      );
      await recordAudit(c, {
        action: 'agent.scopes',
        targetType: 'agent',
        targetId: a.id,
        targetLabel: a.name,
        meta: {
          changed: Object.keys(patch).filter(
            (k) => JSON.stringify(before[k as keyof AgentScopes]) !== JSON.stringify(next[k as keyof AgentScopes]),
          ),
        },
      });
      return toAgentDto((await one<AgentRow>(c.db, sql`${agentSelect} where a.id = ${a.id}`)) as AgentRow);
    });
  },

  async setStatus(ctx, agentId, status) {
    const u = userOf(ctx);
    const orgId = orgOf(ctx);
    const st = parse(z.enum(['active', 'paused', 'stopped']), status);
    return inTx(ctx, async (c) => {
      const a = await one<{ id: string; name: string; status: string; ownerUserId: string }>(
        c.db,
        sql`select id, name, status, owner_user_id as "ownerUserId" from ai_agents where id = ${parse(idSchema, agentId)} and org_id = ${orgId} for update`,
      );
      if (!a) throw notFound('Agent');
      if (!isAdmin(u.role) && a.ownerUserId !== u.userId) {
        if (isStaff(u.role))
          throw new AppError('FORBIDDEN', 'Only admins or the person in charge can change this agent');
        throw notFound('Agent');
      }
      await c.db.execute(
        sql`update ai_agents set status = ${st}::agent_status, pre_stop_status = null where id = ${a.id}`,
      );
      if (st === 'active') {
        // Deliberately resuming an agent ends the org-wide emergency stop; other agents stay stopped.
        await c.db.execute(sql`update orgs set agents_halted_at = null where id = ${orgId}`);
      }
      await c.db.execute(
        sql`select pg_notify('pc_agents', ${JSON.stringify({ agentId: a.id, orgId, change: 'status', status: st })})`,
      );
      await recordAudit(c, {
        action: 'agent.status',
        targetType: 'agent',
        targetId: a.id,
        targetLabel: a.name,
        meta: { from: a.status, to: st },
      });
      return toAgentDto((await one<AgentRow>(c.db, sql`${agentSelect} where a.id = ${a.id}`)) as AgentRow);
    });
  },

  async stopAll(ctx) {
    requireAdmin(ctx);
    const orgId = orgOf(ctx);
    return inTx(ctx, async (c) => {
      const r = await rows<{ id: string }>(
        c.db,
        sql`update ai_agents set pre_stop_status = status, status = 'stopped' where org_id = ${orgId} and status <> 'stopped' returning id`,
      );
      await c.db.execute(sql`update orgs set agents_halted_at = now() where id = ${orgId}`);
      await c.db.execute(sql`select pg_notify('pc_agents', ${JSON.stringify({ orgId, change: 'stop_all' })})`);
      await recordAudit(c, {
        action: 'agent.stop_all',
        targetType: 'org',
        targetId: orgId,
        meta: { stopped: r.length },
      });
      return { stopped: r.length };
    });
  },

  async resumeAll(ctx) {
    requireAdmin(ctx);
    const orgId = orgOf(ctx);
    return inTx(ctx, async (c) => {
      const r = await rows<{ id: string }>(
        c.db,
        sql`update ai_agents set status = pre_stop_status, pre_stop_status = null
            where org_id = ${orgId} and status = 'stopped' and pre_stop_status is not null returning id`,
      );
      await c.db.execute(sql`update orgs set agents_halted_at = null where id = ${orgId}`);
      await c.db.execute(sql`select pg_notify('pc_agents', ${JSON.stringify({ orgId, change: 'resume_all' })})`);
      await recordAudit(c, {
        action: 'agent.resume_all',
        targetType: 'org',
        targetId: orgId,
        meta: { resumed: r.length },
      });
      return { resumed: r.length };
    });
  },

  async rotateToken(ctx, agentId) {
    const u = userOf(ctx);
    const orgId = orgOf(ctx);
    return inTx(ctx, async (c) => {
      const a = await one<{ id: string; name: string; ownerUserId: string }>(
        c.db,
        sql`select id, name, owner_user_id as "ownerUserId" from ai_agents where id = ${parse(idSchema, agentId)} and org_id = ${orgId} for update`,
      );
      if (!a) throw notFound('Agent');
      if (!isAdmin(u.role) && a.ownerUserId !== u.userId) {
        if (isStaff(u.role))
          throw new AppError('FORBIDDEN', 'Only admins or the person in charge can rotate the token');
        throw notFound('Agent');
      }
      const token = newAgentToken();
      await c.db.execute(
        sql`update ai_agents set token_hash = ${sha256(token)}, token_created_at = now() where id = ${a.id}`,
      );
      await c.db.execute(
        sql`select pg_notify('pc_agents', ${JSON.stringify({ agentId: a.id, orgId, change: 'token' })})`,
      );
      await recordAudit(c, { action: 'agent.token_rotate', targetType: 'agent', targetId: a.id, targetLabel: a.name });
      return { token };
    });
  },

  async authenticateAgent(db, token) {
    if (typeof token !== 'string' || !token.startsWith(AGENT_TOKEN_PREFIX) || token.length > 200) return null;
    const r = await one<{
      agentId: string;
      orgId: string;
      status: string;
      scopes: Partial<AgentScopes>;
      machineId: string | null;
      label: string;
      halted: boolean;
    }>(
      db,
      sql`select a.id as "agentId", a.org_id as "orgId", a.status, a.scopes, a.machine_id as "machineId", a.name as label,
                 (o.agents_halted_at is not null) as halted
          from ai_agents a join orgs o on o.id = a.org_id
          where a.token_hash = ${sha256(token)} and o.deleted_at is null`,
    );
    if (!r) return null;
    return {
      agentId: r.agentId,
      orgId: r.orgId,
      status: r.halted ? 'stopped' : r.status,
      scopes: readScopes(r.scopes),
      machineId: r.machineId,
      label: r.label,
    };
  },

  async authorizeAction(ctx, action) {
    if (ctx.actor.type !== 'agent') throw new AppError('FORBIDDEN', 'Agent context required');
    const { agentId, orgId } = ctx.actor;
    const act = parse(
      z.object({
        tool: z.string().min(1).max(64),
        path: z.string().max(2048).optional(),
        url: z.string().max(4096).optional(),
      }),
      action,
    );
    const a = await one<{
      name: string;
      status: string;
      scopes: Partial<AgentScopes>;
      halted: boolean;
      timezone: string;
    }>(
      ctx.db,
      sql`select a.name, a.status, a.scopes, (o.agents_halted_at is not null) as halted, o.timezone
          from ai_agents a join orgs o on o.id = a.org_id where a.id = ${agentId} and a.org_id = ${orgId} and o.deleted_at is null`,
    );
    const decision = a
      ? decideAction(
          {
            status: a.status,
            orgHalted: a.halted,
            scopes: readScopes(a.scopes),
            timezone: a.timezone,
            now: nowOf(ctx),
          },
          act,
        )
      : { allowed: false as const, reason: 'agent_not_found' };
    const target = act.path ?? act.url ?? act.tool;
    await writeAudit(ctx.db, [
      {
        orgId,
        actorType: 'agent',
        actorId: agentId,
        actorLabel: a?.name ?? ctx.actor.label,
        action: 'agent.action',
        targetType: act.path ? 'file' : act.url ? 'url' : 'tool',
        targetId: agentId,
        targetLabel: target.slice(0, 500),
        result: decision.allowed ? 'ok' : 'blocked',
        ip: ctx.ip ?? null,
        meta: { tool: act.tool, ...(decision.allowed ? {} : { reason: decision.reason }) },
      },
    ]);
    return decision.allowed ? { allowed: true } : { allowed: false, reason: decision.reason };
  },
};
