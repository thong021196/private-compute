import { sql } from 'drizzle-orm';
import { z } from 'zod';
import type { HostDto, HostService } from '../contracts';
import type { Db } from '../db';
import { AppError } from '../errors';
import { newId } from '../ids';
import { CODE_ALPHABET, randomFrom, randomToken, sha256 } from '../lib/crypto';
import { env } from '../lib/env';
import { notFound, parse } from '../lib/errors';
import { MAIL, queueEmail } from '../lib/mail';
import { clampLimit, decodeCursor, keysetBefore, pageWithTotal, toPage } from '../lib/pagination';
import { limit } from '../lib/rate-limit';
import { isAdmin, orgOf, requireAdmin, requireStaff, userOf } from '../lib/rbac';
import { arr, one, rows, searchWhere, where } from '../lib/sql';
import { cleanName } from '../lib/text';
import { dbTx, inTx } from '../lib/tx';
import { freeDiskGb } from '../lib/ubuntu-servers';
import { recordAudit, writeAudit } from './audit';
import { machineSelect, toMachineDto } from './machines';
import { loadPolicies } from './orgs';

const REG_CODE_TTL_MS = 24 * 3_600_000;
/** external_ref of an office PC: its agent manages exactly one computer, the one it runs on. */
const PC_REF = 'this-pc';
export const HOST_TOKEN_PREFIX = 'pch_';
const idSchema = z.string().min(1).max(64);
const HOST_OFFLINE_EMAIL_EVERY_SEC = 6 * 3600;

const capacitySchema = z.object({
  cpuCores: z.number().int().min(0).max(4096),
  ramMb: z.number().int().min(0).max(2_000_000_000),
  diskGb: z.number().int().min(0).max(2_000_000_000),
  diskUsedGb: z.number().int().min(0).max(2_000_000_000),
  os: z.string().trim().max(200).optional(),
  agentVersion: z.string().trim().max(50).optional(),
});

/** Emails owners/admins (each in their own language) when a host goes offline; at most once per 6 h per host. */
async function queueHostOfflineEmails(
  db: Db,
  hosts: { hostId: string; orgId: string; name: string; lastSeenAt: Date | null }[],
): Promise<void> {
  for (const h of hosts) {
    const recent = await one<{ n: number }>(
      db,
      sql`select count(*)::int as n from audit_events
          where org_id = ${h.orgId} and target_id = ${h.hostId} and action = 'host.offline'
            and at > now() - make_interval(secs => ${HOST_OFFLINE_EMAIL_EVERY_SEC})`,
    );
    if ((recent?.n ?? 0) > 0) continue;
    const people = await rows<{ email: string; locale: string; orgName: string }>(
      db,
      sql`select u.email, u.locale, o.name as "orgName" from memberships m
          join users u on u.id = m.user_id join orgs o on o.id = m.org_id
          where m.org_id = ${h.orgId} and m.role in ('owner', 'admin') and m.status = 'active' and o.deleted_at is null`,
    );
    for (const p of people) {
      const lang = p.locale === 'en' ? 'en' : 'vi';
      const m = MAIL.hostOffline(lang, {
        host: h.name,
        orgName: p.orgName,
        lastSeenAt: (h.lastSeenAt ?? new Date()).toISOString().slice(0, 16).replace('T', ' '),
        url: `${env.appUrl}/${lang}/app/hosts/${h.hostId}`,
      });
      await queueEmail(db, { to: p.email, ...m, meta: { kind: 'host_offline', orgId: h.orgId, hostId: h.hostId } });
    }
  }
}

/** Canonical form of a registration code: upper-case, no whitespace, "PCR-XXXX-XXXX-XXXX". */
export function normalizeRegistrationCode(code: string): string {
  const raw = String(code ?? '')
    .toUpperCase()
    .replace(/[^0-9A-Z]/g, '');
  const body = raw.startsWith('PCR') ? raw.slice(3) : raw;
  if (body.length !== 12) return '';
  return `PCR-${body.slice(0, 4)}-${body.slice(4, 8)}-${body.slice(8, 12)}`;
}

type HostRow = {
  id: string;
  name: string;
  location: string;
  platform: HostDto['platform'];
  status: HostDto['status'];
  os: string;
  cpuCores: number;
  cpuPct: number;
  ramMb: number;
  ramAllocatedMb: number;
  diskGb: number;
  diskUsedGb: number;
  diskFreeGb: number;
  machineCount: number;
  agentVersion: string;
  lastSeenAt: Date | null;
  createdAt: Date;
  ip: string | null;
  _ck: string;
};

const hostColumns = sql`h.id, h.name, h.location, h.platform, h.status, h.os, h.cpu_cores as "cpuCores", h.cpu_pct as "cpuPct",
    h.ram_mb as "ramMb", coalesce(a.ram, 0)::int as "ramAllocatedMb", h.disk_gb as "diskGb", h.disk_used_gb as "diskUsedGb", ${freeDiskGb} as "diskFreeGb",
    coalesce(a.n, 0)::int as "machineCount", h.agent_version as "agentVersion", h.last_seen_at as "lastSeenAt",
    h.created_at as "createdAt", h.ip, h.created_at::text as _ck`;
const hostFrom = sql`from hosts h
  left join lateral (select sum(m.ram_mb) as ram, count(*) as n from machines m where m.host_id = h.id and m.status <> 'deleting') a on true`;
const hostSelect = sql`select ${hostColumns} ${hostFrom}`;

const toHostDto = (r: HostRow): HostDto & { ip: string | null } => ({
  id: r.id,
  name: r.name,
  location: r.location,
  platform: r.platform,
  status: r.status,
  os: r.os,
  cpuCores: r.cpuCores,
  cpuPct: r.cpuPct,
  ramMb: r.ramMb,
  ramAllocatedMb: r.ramAllocatedMb,
  diskGb: r.diskGb,
  diskUsedGb: r.diskUsedGb,
  diskFreeGb: Math.max(0, r.diskFreeGb),
  machineCount: r.machineCount,
  agentVersion: r.agentVersion,
  lastSeenAt: r.lastSeenAt ? r.lastSeenAt.toISOString() : null,
  createdAt: r.createdAt.toISOString(),
  ip: r.ip,
});

/** Newest hosts as a JSON array (for one-statement page queries); map rows with hostFromJson. */
export function newestHostsJson(orgId: string, limit: number) {
  return sql`(select coalesce(json_agg(x order by x."createdAt" desc, x.id desc), '[]') from (
      select ${hostColumns} ${hostFrom} where h.org_id = ${orgId} and h.kind = 'server' order by h.created_at desc, h.id desc limit ${limit}) x)`;
}
export function hostFromJson(
  r: Omit<HostRow, 'lastSeenAt' | 'createdAt'> & { lastSeenAt: string | null; createdAt: string },
) {
  return toHostDto({
    ...r,
    lastSeenAt: r.lastSeenAt ? new Date(r.lastSeenAt) : null,
    createdAt: new Date(r.createdAt),
  });
}

const registerSchema = z.object({
  code: z.string().min(1).max(64),
  name: z.string().transform(cleanName).pipe(z.string().min(1).max(80)),
  platform: z.enum(['hyperv', 'proxmox', 'incus', 'mock', 'pc']),
  os: z.string().trim().max(120).default(''),
  cpuCores: z.number().int().min(0).max(4096),
  ramMb: z
    .number()
    .int()
    .min(0)
    .max(64 * 1024 * 1024),
  diskGb: z.number().int().min(0).max(10_000_000),
  agentVersion: z.string().trim().max(40).default(''),
  ip: z.string().max(100).optional(),
});

export const hosts: HostService = {
  async createRegistrationCode(ctx) {
    const u = requireAdmin(ctx);
    const orgId = orgOf(ctx);
    const code = `PCR-${randomFrom(CODE_ALPHABET, 4)}-${randomFrom(CODE_ALPHABET, 4)}-${randomFrom(CODE_ALPHABET, 4)}`;
    const expiresAt = new Date(Date.now() + REG_CODE_TTL_MS);
    await inTx(ctx, async (c) => {
      await c.db.execute(
        sql`insert into registration_codes (code_hash, org_id, created_by, expires_at) values (${sha256(code)}, ${orgId}, ${u.userId}, ${expiresAt})`,
      );
      await recordAudit(c, {
        action: 'host.registration_code',
        targetType: 'org',
        targetId: orgId,
        meta: { expiresAt: expiresAt.toISOString(), hint: code.slice(-4) },
      });
    });
    return { code, expiresAt: expiresAt.toISOString() };
  },

  async createPcCode(ctx, input) {
    const u = userOf(ctx);
    const orgId = orgOf(ctx);
    const p = parse(z.object({ ownerUserId: idSchema.nullish() }), input ?? {});
    const ownerUserId = p.ownerUserId === undefined ? u.userId : p.ownerUserId;
    if (!isAdmin(u.role)) {
      if (ownerUserId !== u.userId) throw new AppError('FORBIDDEN', 'You can only add your own computer');
      if (!(await loadPolicies(ctx.db, orgId)).session.selfAddPhysical)
        throw new AppError('POLICY', 'Your company does not allow adding your own PC', {
          policy: 'session.selfAddPhysical',
        });
    }
    await limit(ctx.db, `pc_code:${orgId}:${u.userId}`, 60, 3600);
    const code = `PCR-${randomFrom(CODE_ALPHABET, 4)}-${randomFrom(CODE_ALPHABET, 4)}-${randomFrom(CODE_ALPHABET, 4)}`;
    const id = sha256(code);
    const expiresAt = new Date(Date.now() + REG_CODE_TTL_MS);
    await inTx(ctx, async (c) => {
      if (ownerUserId && ownerUserId !== u.userId) {
        const m = await one(
          c.db,
          sql`select 1 from memberships where org_id = ${orgId} and user_id = ${ownerUserId} and status = 'active'`,
        );
        if (!m) throw notFound('Member');
      }
      await c.db.execute(
        sql`insert into registration_codes (code_hash, org_id, created_by, kind, owner_user_id, expires_at)
            values (${id}, ${orgId}, ${u.userId}, 'pc', ${ownerUserId}, ${expiresAt})`,
      );
      await recordAudit(c, {
        action: 'machine.pc_code',
        targetType: 'org',
        targetId: orgId,
        meta: { expiresAt: expiresAt.toISOString(), hint: code.slice(-4), ownerUserId },
      });
    });
    return { id, code, expiresAt: expiresAt.toISOString() };
  },

  async pcCodeStatus(ctx, id) {
    const u = userOf(ctx);
    const r = await one<{ machineId: string | null; expired: boolean }>(
      ctx.db,
      sql`select machine_id as "machineId", (used_at is null and expires_at <= now()) as expired from registration_codes
          where code_hash = ${parse(idSchema, id)} and org_id = ${orgOf(ctx)} and created_by = ${u.userId} and kind = 'pc'`,
    );
    if (!r) throw notFound('Code');
    if (!r.machineId) return { machine: null, expired: r.expired };
    // Registering proves only that the code arrived; it counts once the installed service itself has called in.
    const m = await one<Parameters<typeof toMachineDto>[0]>(
      ctx.db,
      sql`${machineSelect} where m.id = ${r.machineId} and m.org_id = ${orgOf(ctx)} and h.status <> 'registering'`,
    );
    return { machine: m ? toMachineDto(m) : null, expired: false };
  },

  async registerHost(db, input) {
    const p = parse(registerSchema, input);
    if (p.ip) await limit(db, `host_register:${p.ip}`, 20, 900);
    const code = normalizeRegistrationCode(p.code);
    if (!code)
      throw new AppError('UNAUTHENTICATED', 'Registration code is invalid or expired', {
        reason: 'invalid_registration_code',
      });
    return dbTx(db, async (tx) => {
      const kind = p.platform === 'pc' ? 'pc' : 'server';
      const rc = await one<{ orgId: string; ownerUserId: string | null }>(
        tx,
        sql`update registration_codes rc set used_at = now()
            from orgs o
            where rc.code_hash = ${sha256(code)} and rc.kind = ${kind} and rc.used_at is null and rc.expires_at > now() and o.id = rc.org_id and o.deleted_at is null
            returning rc.org_id as "orgId", rc.owner_user_id as "ownerUserId"`,
      );
      if (!rc)
        throw new AppError('UNAUTHENTICATED', 'Registration code is invalid or expired', {
          reason: 'invalid_registration_code',
        });
      const hostId = newId('hst');
      const token = `${HOST_TOKEN_PREFIX}${randomToken(32)}`;
      await tx.execute(
        sql`insert into hosts (id, org_id, name, kind, platform, status, os, cpu_cores, ram_mb, disk_gb, agent_version, ip, token_hash)
            values (${hostId}, ${rc.orgId}, ${p.name}, ${kind}, ${p.platform}::platform, 'registering', ${p.os}, ${p.cpuCores}, ${p.ramMb}, ${p.diskGb},
                    ${p.agentVersion}, ${p.ip ?? null}, ${sha256(token)})`,
      );
      if (kind === 'pc') {
        // The person may have left between creating the code and running the installer: then nobody owns it yet.
        const owner = rc.ownerUserId
          ? await one<{ id: string }>(
              tx,
              sql`select user_id as id from memberships where org_id = ${rc.orgId} and user_id = ${rc.ownerUserId} and status = 'active'`,
            )
          : undefined;
        const machineId = newId('mch');
        await tx.execute(
          sql`insert into machines (id, org_id, name, kind, host_id, owner_user_id, os, vcpu, ram_mb, disk_gb, status, backup_mode, external_ref)
              values (${machineId}, ${rc.orgId}, ${p.name.slice(0, 40)}, 'physical', ${hostId}, ${owner?.id ?? null}, ${p.os.slice(0, 80)},
                      ${p.cpuCores}, ${p.ramMb}, ${p.diskGb}, 'running', 'na', ${PC_REF})`,
        );
        await tx.execute(
          sql`update registration_codes set machine_id = ${machineId} where code_hash = ${sha256(code)}`,
        );
        await writeAudit(tx, [
          {
            orgId: rc.orgId,
            actorType: 'host',
            actorId: hostId,
            actorLabel: p.name,
            action: 'machine.add_physical',
            targetType: 'machine',
            targetId: machineId,
            targetLabel: p.name.slice(0, 40),
            ip: p.ip ?? null,
            meta: {
              os: p.os,
              cpuCores: p.cpuCores,
              ramMb: p.ramMb,
              agentVersion: p.agentVersion,
              ownerUserId: owner?.id ?? null,
            },
          },
        ]);
        return { hostId, orgId: rc.orgId, token };
      }
      await writeAudit(tx, [
        {
          orgId: rc.orgId,
          actorType: 'host',
          actorId: hostId,
          actorLabel: p.name,
          action: 'host.register',
          targetType: 'host',
          targetId: hostId,
          targetLabel: p.name,
          ip: p.ip ?? null,
          meta: {
            platform: p.platform,
            os: p.os,
            cpuCores: p.cpuCores,
            ramMb: p.ramMb,
            diskGb: p.diskGb,
            agentVersion: p.agentVersion,
          },
        },
      ]);
      return { hostId, orgId: rc.orgId, token };
    });
  },

  async authenticateHost(db, token) {
    if (typeof token !== 'string' || !token.startsWith(HOST_TOKEN_PREFIX) || token.length > 200) return null;
    const r = await one<{ hostId: string; orgId: string }>(
      db,
      sql`select h.id as "hostId", h.org_id as "orgId" from hosts h join orgs o on o.id = h.org_id
          where h.token_hash = ${sha256(token)} and o.deleted_at is null`,
    );
    return r ?? null;
  },

  async recordHeartbeats(db, beats) {
    if (!Array.isArray(beats) || beats.length === 0) return;
    // Keep only the newest beat per host (UPDATE … FROM must not see duplicate keys).
    const latest = new Map<string, (typeof beats)[number]>();
    for (const b of beats) {
      if (!b || typeof b.hostId !== 'string') continue;
      const prev = latest.get(b.hostId);
      if (!prev || new Date(prev.at).getTime() <= new Date(b.at).getTime()) latest.set(b.hostId, b);
    }
    const list = [...latest.values()];
    if (list.length === 0) return;
    const ids = list.map((b) => b.hostId);
    const cpu = list.map((b) => Math.max(0, Math.min(100, Math.round(Number(b.cpuPct) || 0))));
    const disk = list.map((b) => Math.max(0, Math.round(Number(b.diskUsedGb) || 0)));
    const at = list.map((b) => new Date(b.at).toISOString());
    // One UPDATE … FROM unnest for the whole batch; the CTE returns only hosts that came back from offline.
    const back = await rows<{ id: string; orgId: string; name: string }>(
      db,
      sql`with u as (
            update hosts h set cpu_pct = b.cpu, disk_used_gb = b.disk, status = 'online',
                   last_seen_at = greatest(coalesce(h.last_seen_at, b.at), b.at)
            from (select x.id, x.cpu, x.disk, x.at, h2.status as old_status
                  from unnest(${arr(ids)}::text[], ${arr(cpu)}::int[], ${arr(disk)}::int[], ${arr(at)}::timestamptz[]) as x(id, cpu, disk, at)
                  join hosts h2 on h2.id = x.id) b
            where h.id = b.id
            returning h.id, h.org_id, h.name, h.kind, b.old_status)
          select id, org_id as "orgId", name from u where old_status = 'offline' and kind = 'server'`,
    );
    if (back.length) {
      await writeAudit(
        db,
        back.map((h) => ({
          orgId: h.orgId,
          actorType: 'system' as const,
          actorId: null,
          actorLabel: 'system',
          action: 'host.online',
          targetType: 'host',
          targetId: h.id,
          targetLabel: h.name,
        })),
      );
    }
    const vms = list.flatMap((b) =>
      (b.vms ?? [])
        .filter((v) => v && typeof v.externalRef === 'string')
        .map((v) => ({
          h: b.hostId,
          r: v.externalRef,
          s: v.status === 'running' ? 'running' : 'stopped',
          at: new Date(b.at).toISOString(),
        })),
    );
    if (vms.length) {
      await db.execute(
        sql`update machines m set status = v.status::machine_status
            from unnest(${arr(vms.map((v) => v.h))}::text[], ${arr(vms.map((v) => v.r))}::text[], ${arr(vms.map((v) => v.s))}::text[], ${arr(vms.map((v) => v.at))}::timestamptz[]) as v(host_id, ref, status, at)
            where m.host_id = v.host_id and m.external_ref = v.ref and m.status in ('running', 'stopped') and m.status::text <> v.status
              -- Beats are written in batches: a job result that arrived after this report is newer than it.
              and not exists (select 1 from jobs j where j.machine_id = m.id and j.updated_at > v.at)`,
      );
    }
  },

  async syncTemplates(db, hostId, items) {
    await dbTx(db, async (tx) => {
      const h = await one<{ orgId: string }>(tx, sql`select org_id as "orgId" from hosts where id = ${hostId}`);
      if (!h) return;
      // Servers of one company report at the same time; what one adds the other must not remove.
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`templates:${h.orgId}`}, 0))`);
      await tx.execute(sql`delete from host_templates where host_id = ${hostId}`);
      for (const t of items) {
        const row = await one<{ id: string }>(
          tx,
          sql`insert into templates (id, org_id, name, os, apps) values (${newId('tpl')}, ${h.orgId}, ${t.name}, ${t.os}, ${t.apps})
              on conflict (org_id, name, os) do update set apps = excluded.apps returning id`,
        );
        await tx.execute(
          sql`insert into host_templates (host_id, template_id, source_ref) values (${hostId}, ${row?.id}, ${t.ref})
              on conflict do nothing`,
        );
      }
      await tx.execute(
        sql`delete from templates t where t.org_id = ${h.orgId}
            and not exists (select 1 from host_templates ht where ht.template_id = t.id)`,
      );
    });
  },

  async updateCapacity(db, hostId, input) {
    const id = parse(idSchema, hostId);
    const p = parse(capacitySchema, input);
    return dbTx(db, async (tx) => {
      const cur = await one<{
        orgId: string;
        name: string;
        kind: string;
        cpuCores: number;
        ramMb: number;
        diskGb: number;
        diskUsedGb: number;
        os: string;
        agentVersion: string;
        allocatedMb: number;
      }>(
        tx,
        sql`select org_id as "orgId", name, kind, cpu_cores as "cpuCores", ram_mb as "ramMb", disk_gb as "diskGb",
                   disk_used_gb as "diskUsedGb", os, agent_version as "agentVersion",
                   (select coalesce(sum(m.ram_mb), 0)::int from machines m where m.host_id = h.id and m.status <> 'deleting') as "allocatedMb"
            from hosts h where id = ${id} for update`,
      );
      if (!cur) throw notFound('Host');
      const next = {
        cpuCores: p.cpuCores,
        ramMb: p.ramMb,
        diskGb: p.diskGb,
        os: p.os ?? cur.os,
        agentVersion: p.agentVersion ?? cur.agentVersion,
      };
      const changes: Record<string, { from: string | number; to: string | number }> = {};
      for (const k of ['cpuCores', 'ramMb', 'diskGb', 'os', 'agentVersion'] as const) {
        if (cur[k] !== next[k]) changes[k] = { from: cur[k], to: next[k] };
      }
      const changed = Object.keys(changes);
      // Disk usage moves constantly (heartbeats also write it): stored, never audited.
      if (changed.length === 0 && cur.diskUsedGb === p.diskUsedGb) return { changed };
      await tx.execute(
        sql`update hosts set cpu_cores = ${next.cpuCores}, ram_mb = ${next.ramMb}, disk_gb = ${next.diskGb},
                             disk_used_gb = ${p.diskUsedGb}, os = ${next.os}, agent_version = ${next.agentVersion}
            where id = ${id}`,
      );
      if (cur.kind === 'pc') {
        await tx.execute(
          sql`update machines set os = ${next.os.slice(0, 80)}, vcpu = ${next.cpuCores}, ram_mb = ${next.ramMb}, disk_gb = ${next.diskGb} where host_id = ${id}`,
        );
      } else if (changed.length) {
        const overcommitted = next.ramMb < cur.allocatedMb;
        await writeAudit(tx, [
          {
            orgId: cur.orgId,
            actorType: 'host',
            actorId: id,
            actorLabel: cur.name,
            action: 'host.capacity_change',
            targetType: 'host',
            targetId: id,
            targetLabel: cur.name,
            result: overcommitted ? 'warn' : 'ok',
            meta: { changes, ...(overcommitted ? { overcommitted: true, allocatedMb: cur.allocatedMb } : {}) },
          },
        ]);
      }
      return { changed };
    });
  },

  async markStaleHostsOffline(db, olderThanMs) {
    const secs = Math.max(1, Number(olderThanMs) / 1000);
    return dbTx(db, async (tx) => {
      const all = await rows<{ hostId: string; orgId: string; name: string; lastSeenAt: Date | null; kind: string }>(
        tx,
        sql`update hosts set status = 'offline'
            where status = 'online' and last_seen_at < now() - make_interval(secs => ${secs})
            returning id as "hostId", org_id as "orgId", name, last_seen_at as "lastSeenAt", kind`,
      );
      // An office PC that goes quiet was switched off or put to sleep: show it as off. No alarm, no email.
      const pcs = all.filter((h) => h.kind === 'pc').map((h) => h.hostId);
      if (pcs.length)
        await tx.execute(
          sql`update machines set status = 'stopped' where host_id = any(${arr(pcs)}::text[]) and status = 'running'`,
        );
      const r = all.filter((h) => h.kind !== 'pc');
      await queueHostOfflineEmails(tx, r);
      await writeAudit(
        tx,
        r.map((h) => ({
          orgId: h.orgId,
          actorType: 'system' as const,
          actorId: null,
          actorLabel: 'system',
          action: 'host.offline',
          targetType: 'host',
          targetId: h.hostId,
          targetLabel: h.name,
          result: 'warn' as const,
        })),
      );
      return all.map(({ hostId, orgId }) => ({ hostId, orgId }));
    });
  },

  async listHosts(ctx, q) {
    requireStaff(ctx);
    const orgId = orgOf(ctx);
    const p = parse(
      z.object({
        q: z.string().max(200).optional(),
        cursor: z.string().max(500).nullish(),
        limit: z.number().int().optional(),
      }),
      q ?? {},
    );
    const lim = clampLimit(p.limit);
    const cursor = decodeCursor(p.cursor);
    const filters = where(sql`h.org_id = ${orgId} and h.kind = 'server'`, searchWhere(sql`h.search`, p.q));
    const { rows: fetched, total } = await pageWithTotal<HostRow>(
      ctx.db,
      (totalColumn) =>
        sql`select ${hostColumns}, ${totalColumn} ${hostFrom}
            where ${filters} and ${keysetBefore(sql`h.created_at`, sql`h.id`, cursor) ?? sql`true`}
            order by h.created_at desc, h.id desc limit ${lim + 1}`,
      sql`select count(*)::int as n from hosts h where ${filters}`,
      !!cursor,
    );
    return toPage(fetched, lim, (r) => r.id, toHostDto, total);
  },

  async getHost(ctx, hostId) {
    requireStaff(ctx);
    const r = await one<HostRow>(
      ctx.db,
      sql`${hostSelect} where h.id = ${parse(idSchema, hostId)} and h.org_id = ${orgOf(ctx)} and h.kind = 'server'`,
    );
    if (!r) throw notFound('Host');
    return toHostDto(r);
  },

  async updateHost(ctx, hostId, patch) {
    requireAdmin(ctx);
    const orgId = orgOf(ctx);
    const p = parse(
      z.strictObject({
        name: z.string().transform(cleanName).pipe(z.string().min(1).max(80)).optional(),
        location: z.string().transform(cleanName).pipe(z.string().max(120)).optional(),
      }),
      patch ?? {},
    );
    return inTx(ctx, async (c) => {
      const h = await one<{ id: string; name: string; location: string }>(
        c.db,
        sql`select id, name, location from hosts where id = ${parse(idSchema, hostId)} and org_id = ${orgId} and kind = 'server' for update`,
      );
      if (!h) throw notFound('Host');
      await c.db.execute(
        sql`update hosts set name = ${p.name ?? h.name}, location = ${p.location ?? h.location} where id = ${h.id}`,
      );
      await recordAudit(c, {
        action: 'host.update',
        targetType: 'host',
        targetId: h.id,
        targetLabel: p.name ?? h.name,
        meta: { changed: Object.keys(p) },
      });
      const r = await one<HostRow>(c.db, sql`${hostSelect} where h.id = ${h.id}`);
      return toHostDto(r as HostRow);
    });
  },

  async removeHost(ctx, hostId) {
    requireAdmin(ctx);
    const orgId = orgOf(ctx);
    await inTx(ctx, async (c) => {
      const h = await one<{ id: string; name: string }>(
        c.db,
        sql`select id, name from hosts where id = ${parse(idSchema, hostId)} and org_id = ${orgId} and kind = 'server' for update`,
      );
      if (!h) throw notFound('Host');
      const n = await one<{ n: number }>(c.db, sql`select count(*)::int as n from machines where host_id = ${h.id}`);
      if ((n?.n ?? 0) > 0)
        throw new AppError('CONFLICT', 'Move or delete the machines on this server first', {
          reason: 'host_has_machines',
          machineCount: n?.n ?? 0,
        });
      await c.db.execute(
        sql`update jobs set status = 'cancelled', updated_at = now() where host_id = ${h.id} and status in ('queued', 'running')`,
      );
      await c.db.execute(sql`delete from hosts where id = ${h.id}`);
      await recordAudit(c, { action: 'host.remove', targetType: 'host', targetId: h.id, targetLabel: h.name });
    });
  },
};
