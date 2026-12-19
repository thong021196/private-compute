import { sql } from 'drizzle-orm';
import { z } from 'zod';
import type { AuditDto, AuditService, Ctx, Page } from '../contracts';
import type { Db } from '../db';
import { parse } from '../lib/errors';
import { clampLimit, decodeCursor, keysetBefore, pageWithTotal, toPage } from '../lib/pagination';
import { isStaff, orgOf, userOf } from '../lib/rbac';
import { rows, searchWhere, where } from '../lib/sql';
import { csvCell } from '../lib/text';

export interface AuditEntry {
  orgId: string | null;
  actorType: 'user' | 'agent' | 'system' | 'host';
  actorId: string | null;
  actorLabel: string;
  action: string;
  targetType?: string | null;
  targetId?: string | null;
  targetLabel?: string | null;
  result?: AuditDto['result'];
  ip?: string | null;
  meta?: Record<string, unknown>;
  at?: Date;
}

/** Actor → audit columns. */
export function actorFields(ctx: Ctx): Pick<AuditEntry, 'orgId' | 'actorType' | 'actorId' | 'actorLabel'> {
  const a = ctx.actor;
  switch (a.type) {
    case 'user':
      return { orgId: a.orgId, actorType: 'user', actorId: a.userId, actorLabel: a.label };
    case 'agent':
      return { orgId: a.orgId, actorType: 'agent', actorId: a.agentId, actorLabel: a.label };
    case 'host':
      return { orgId: a.orgId, actorType: 'host', actorId: a.hostId, actorLabel: a.label };
    case 'operator':
      return { orgId: null, actorType: 'user', actorId: a.userId, actorLabel: a.label };
    case 'system':
      return { orgId: null, actorType: 'system', actorId: null, actorLabel: a.label };
  }
}

/** Low-level multi-row insert. Use inside the same transaction as the mutation. */
export async function writeAudit(db: Db, entries: AuditEntry[]): Promise<void> {
  if (entries.length === 0) return;
  const values = entries.map(
    (e) =>
      sql`(${e.orgId}, ${e.at ?? null}::timestamptz, ${e.actorType}::actor_type, ${e.actorId}, ${e.actorLabel ?? ''}, ${e.action},
          ${e.targetType ?? null}, ${e.targetId ?? null}, ${e.targetLabel ?? ''}, ${e.result ?? 'ok'}::audit_result, ${e.ip ?? null},
          ${JSON.stringify(e.meta ?? {})}::jsonb)`,
  );
  await db.execute(sql`insert into audit_events
      (org_id, at, actor_type, actor_id, actor_label, action, target_type, target_id, target_label, result, ip, meta)
    select org_id, coalesce(at, now()), actor_type, actor_id, actor_label, action, target_type, target_id, target_label, result, ip, meta
    from (values ${sql.join(values, sql`, `)}) as v(org_id, at, actor_type, actor_id, actor_label, action, target_type, target_id, target_label, result, ip, meta)`);
}

export async function recordAudit(
  ctx: Ctx,
  e: {
    action: string;
    targetType?: string | null;
    targetId?: string | null;
    targetLabel?: string | null;
    result?: AuditDto['result'];
    meta?: Record<string, unknown>;
    orgId?: string | null;
  },
): Promise<void> {
  const a = actorFields(ctx);
  await writeAudit(ctx.db, [
    {
      ...a,
      orgId: e.orgId !== undefined ? e.orgId : a.orgId,
      ip: ctx.ip ?? null,
      action: e.action,
      targetType: e.targetType ?? null,
      targetId: e.targetId ?? null,
      targetLabel: e.targetLabel ?? '',
      result: e.result ?? 'ok',
      meta: e.meta ?? {},
    },
  ]);
}

type AuditRow = {
  id: string;
  at: Date;
  actorType: AuditDto['actorType'];
  actorLabel: string;
  action: string;
  targetType: string | null;
  targetLabel: string;
  result: AuditDto['result'];
  ip: string | null;
  meta: Record<string, unknown>;
  _ck: string;
};

const toDto = (r: AuditRow): AuditDto => ({
  id: Number(r.id),
  at: r.at.toISOString(),
  actorType: r.actorType,
  actorLabel: r.actorLabel,
  action: r.action,
  targetType: r.targetType,
  targetLabel: r.targetLabel,
  result: r.result,
  ip: r.ip,
  meta: r.meta ?? {},
});

const listSchema = z.object({
  q: z.string().max(200).optional(),
  cursor: z.string().max(500).nullish(),
  limit: z.number().int().optional(),
  actorType: z.enum(['user', 'agent', 'system', 'host']).optional(),
  since: z.iso.datetime({ offset: true }).or(z.iso.date()).optional(),
  targetId: z.string().max(100).optional(),
  action: z.string().max(100).optional(),
  result: z.enum(['ok', 'blocked', 'warn', 'failed']).optional(),
});

/** Visibility: staff see the whole org; members see only their own events (SPEC §5). */
function scopeWhere(ctx: Ctx) {
  const orgId = orgOf(ctx);
  const u = userOf(ctx);
  return where(sql`a.org_id = ${orgId}`, isStaff(u.role) ? undefined : sql`a.actor_id = ${u.userId}`);
}

export const audit: AuditService = {
  async record(ctx, e) {
    await recordAudit(ctx, e);
  },

  async list(ctx, q): Promise<Page<AuditDto>> {
    const p = parse(listSchema, q ?? {});
    const limit = clampLimit(p.limit);
    const cursor = decodeCursor(p.cursor);
    const filters = where(
      scopeWhere(ctx),
      p.actorType ? sql`a.actor_type = ${p.actorType}::actor_type` : undefined,
      p.since ? sql`a.at >= ${p.since}::timestamptz` : undefined,
      p.targetId ? sql`a.target_id = ${p.targetId}` : undefined,
      p.action
        ? p.action.endsWith('.')
          ? sql`a.action like ${`${p.action}%`}`
          : sql`a.action = ${p.action}`
        : undefined,
      p.result ? sql`a.result = ${p.result}::audit_result` : undefined,
      searchWhere(sql`a.search`, p.q),
    );
    const { rows: fetched, total } = await pageWithTotal<AuditRow>(
      ctx.db,
      (totalColumn) =>
        sql`select a.id::text as id, a.at, a.actor_type as "actorType", a.actor_label as "actorLabel", a.action,
                   a.target_type as "targetType", a.target_label as "targetLabel", a.result, a.ip, a.meta, a.at::text as _ck,
                   ${totalColumn}
            from audit_events a
            where ${filters} and ${keysetBefore(sql`a.at`, sql`a.id`, cursor, 'bigint') ?? sql`true`}
            order by a.at desc, a.id desc
            limit ${limit + 1}`,
      sql`select count(*)::int as n from audit_events a where ${filters}`,
      !!cursor,
    );
    return toPage(fetched, limit, (r) => r.id, toDto, total);
  },

  async exportCsv(ctx, q) {
    const p = parse(z.object({ since: listSchema.shape.since }), q ?? {});
    const data = await rows<AuditRow & { actorId: string | null; targetId: string | null }>(
      ctx.db,
      sql`select a.id::text as id, a.at, a.actor_type as "actorType", a.actor_id as "actorId", a.actor_label as "actorLabel", a.action,
                 a.target_type as "targetType", a.target_id as "targetId", a.target_label as "targetLabel", a.result, a.ip, a.meta, a.at::text as _ck
          from audit_events a
          where ${where(scopeWhere(ctx), p.since ? sql`a.at >= ${p.since}::timestamptz` : undefined)}
          order by a.at desc, a.id desc
          limit 50000`,
    );
    const header = [
      'id',
      'at',
      'actor_type',
      'actor_id',
      'actor',
      'action',
      'target_type',
      'target_id',
      'target',
      'result',
      'ip',
      'meta',
    ];
    const lines = [header.join(',')];
    for (const r of data) {
      lines.push(
        [
          r.id,
          r.at.toISOString(),
          r.actorType,
          r.actorId,
          r.actorLabel,
          r.action,
          r.targetType,
          r.targetId,
          r.targetLabel,
          r.result,
          r.ip,
          r.meta,
        ]
          .map(csvCell)
          .join(','),
      );
    }
    await recordAudit(ctx, {
      action: 'audit.export',
      targetType: 'org',
      targetId: orgOf(ctx),
      meta: { rows: data.length, since: p.since ?? null },
    });
    return `\uFEFF${lines.join('\r\n')}\r\n`;
  },
};
