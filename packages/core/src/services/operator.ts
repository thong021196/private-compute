import { sql } from 'drizzle-orm';
import { z } from 'zod';
import type { Ctx, OperatorService } from '../contracts';
import { AppError } from '../errors';
import { parse } from '../lib/errors';
import { clampLimit, decodeCursor, keysetBefore, toPage } from '../lib/pagination';
import { one, rows, searchWhere, where } from '../lib/sql';

/** Operators see platform-level counts only — never tenant content (SPEC §5). */
function requireOperator(ctx: Ctx): void {
  if (ctx.actor.type !== 'operator') throw new AppError('FORBIDDEN', 'Operator access required');
}

/** The newest host-agent version on the platform (pc_semver over DISTINCT versions only). */
const latestCte = sql`latest as (
  select d.v, pc_semver(d.v) as a from (select distinct agent_version as v from hosts where kind = 'server' and agent_version <> '') d
  order by pc_semver(d.v) desc limit 1)`;

type OrgRow = {
  id: string;
  name: string;
  slug: string;
  plan: string;
  users: number;
  agents: number;
  hosts: number;
  hostsOffline: number;
  agentVersion: string | null;
  createdAt: Date;
  _ck: string;
};

export const operator: OperatorService = {
  async platformStats(ctx) {
    requireOperator(ctx);
    const r = await one<{
      orgs: number;
      users: number;
      agents: number;
      hosts: number;
      hostsOffline: number;
      machines: number;
    }>(
      ctx.db,
      sql`select (select count(*)::int from orgs where deleted_at is null) as orgs,
                 (select count(*)::int from users) as users,
                 (select count(*)::int from ai_agents) as agents,
                 (select count(*)::int from hosts where kind = 'server') as hosts,
                 (select count(*)::int from hosts where kind = 'server' and status = 'offline') as "hostsOffline",
                 (select count(*)::int from machines) as machines`,
    );
    return r ?? { orgs: 0, users: 0, agents: 0, hosts: 0, hostsOffline: 0, machines: 0 };
  },

  async listOrgs(ctx, q) {
    requireOperator(ctx);
    const p = parse(
      z.object({
        q: z.string().max(200).optional(),
        cursor: z.string().max(500).nullish(),
        limit: z.number().int().optional(),
        filter: z.enum(['issue', 'old_agent', 'trial']).optional(),
      }),
      q ?? {},
    );
    const limit = clampLimit(p.limit);
    const cursor = decodeCursor(p.cursor);
    const filters = where(
      sql`o.deleted_at is null`,
      p.filter === 'issue'
        ? sql`exists(select 1 from hosts h where h.org_id = o.id and h.kind = 'server' and h.status = 'offline')`
        : undefined,
      p.filter === 'old_agent'
        ? sql`exists(select 1 from hosts h, latest
                where h.org_id = o.id and h.kind = 'server' and h.agent_version <> '' and h.agent_version <> latest.v and pc_semver(h.agent_version) < latest.a)`
        : undefined,
      p.filter === 'trial' ? sql`o.plan = 'trial'` : undefined,
      searchWhere(sql`o.search`, p.q),
    );
    const [fetched, total] = await Promise.all([
      rows<OrgRow>(
        ctx.db,
        sql`with ${latestCte} select o.id, o.name, o.slug, o.plan, o.created_at as "createdAt", o.created_at::text as _ck,
                   (select count(*)::int from memberships m where m.org_id = o.id and m.status = 'active') as users,
                   (select count(*)::int from ai_agents a where a.org_id = o.id) as agents,
                   (select count(*)::int from hosts h where h.org_id = o.id and h.kind = 'server') as hosts,
                   (select count(*)::int from hosts h where h.org_id = o.id and h.kind = 'server' and h.status = 'offline') as "hostsOffline",
                   (select h.agent_version from hosts h where h.org_id = o.id and h.kind = 'server' and h.agent_version <> ''
                      order by pc_semver(h.agent_version) asc limit 1) as "agentVersion"
            from orgs o
            where ${filters} and ${keysetBefore(sql`o.created_at`, sql`o.id`, cursor) ?? sql`true`}
            order by o.created_at desc, o.id desc limit ${limit + 1}`,
      ),
      one<{ n: number }>(ctx.db, sql`with ${latestCte} select count(*)::int as n from orgs o where ${filters}`),
    ]);
    return toPage(
      fetched,
      limit,
      (r) => r.id,
      (r) => ({
        id: r.id,
        name: r.name,
        slug: r.slug,
        plan: r.plan,
        users: r.users,
        agents: r.agents,
        hosts: r.hosts,
        hostsOffline: r.hostsOffline,
        agentVersion: r.agentVersion ?? '',
        createdAt: r.createdAt.toISOString(),
      }),
      total?.n ?? 0,
    );
  },
};
