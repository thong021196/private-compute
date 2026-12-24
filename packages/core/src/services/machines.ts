import { type SQL, sql } from 'drizzle-orm';
import { z } from 'zod';
import type {
  Ctx,
  DesktopGrant,
  JobDto,
  MachineDto,
  MachineKind,
  MachineService,
  MachineStatus,
  Role,
  TemplateDto,
  ViewRequestDto,
} from '../contracts';
import type { Db } from '../db';
import { AppError } from '../errors';
import { newId } from '../ids';
import { ipInCidrs } from '../lib/cidr';
import { type DesktopTokenPayload, encryptDesktopToken } from '../lib/desktop-token';
import { env } from '../lib/env';
import { notFound, parse } from '../lib/errors';
import { normalizeJobErrorCode } from '../lib/job-errors';
import { MAIL, queueEmail } from '../lib/mail';
import { clampLimit, decodeCursor, keysetBefore, toPage } from '../lib/pagination';
import { isAdmin, isStaff, nowOf, orgOf, requireAdmin, requireStaff, userOf } from '../lib/rbac';
import { arr, one, rows, searchWhere, where } from '../lib/sql';
import { cleanName, defaultMachineName } from '../lib/text';
import { dbTx, inTx } from '../lib/tx';
import { actorFields, recordAudit, writeAudit } from './audit';
import { splitBackupsForCap } from './billing';
import { loadOrg, loadPolicies } from './orgs';
import { applyRestoreJobResult } from './restores';

// ---------------------------------------------------------------------------------------------
// Sizes and constants
// ---------------------------------------------------------------------------------------------
export const SIZES = {
  small: { vcpu: 2, ramMb: 4096, diskGb: 80 },
  medium: { vcpu: 4, ramMb: 8192, diskGb: 120 },
  medium_plus: { vcpu: 4, ramMb: 12288, diskGb: 120 },
  large: { vcpu: 8, ramMb: 16384, diskGb: 200 },
} as const;
export type SizeKey = keyof typeof SIZES;

const VIEW_REQUEST_TTL_MS = 5 * 60_000;
const VIEW_SESSION_TTL_MS = 2 * 3_600_000;
const DESKTOP_TOKEN_TTL_MS = 60_000;
/** Placeholder in desktop tokens; not resolvable (RFC 2606), so a token can never make guacd dial anywhere by itself. */
const RELAY_HOSTNAME = 'relay.invalid';

const idSchema = z.string().min(1).max(64);
const machineNameSchema = z.string().transform(cleanName).pipe(z.string().min(1).max(40));

// ---------------------------------------------------------------------------------------------
// Shared selects / mappers
// ---------------------------------------------------------------------------------------------
type MachineRow = {
  id: string;
  name: string;
  kind: MachineKind;
  status: MachineStatus;
  os: string;
  vcpu: number;
  ramMb: number;
  diskGb: number;
  hostId: string | null;
  hostName: string | null;
  location: string | null;
  templateId: string | null;
  ownerId: string | null;
  ownerName: string | null;
  agentId: string | null;
  agentName: string | null;
  accessCount: number;
  backupMode: MachineDto['backupMode'];
  lastBackupAt: Date | null;
  createdAt: Date;
  _ck: string;
};

const machineColumns = sql`m.id, m.name, m.kind, m.status, m.os, m.vcpu, m.ram_mb as "ramMb", m.disk_gb as "diskGb",
    m.host_id as "hostId", h.name as "hostName", m.location, m.template_id as "templateId",
    m.owner_user_id as "ownerId", u.name as "ownerName", ag.id as "agentId", ag.name as "agentName",
    (select count(*)::int from machine_access ma where ma.machine_id = m.id) as "accessCount",
    m.backup_mode as "backupMode", m.last_backup_at as "lastBackupAt", m.created_at as "createdAt", m.created_at::text as _ck`;
const machineFrom = sql`from machines m
  left join hosts h on h.id = m.host_id
  left join users u on u.id = m.owner_user_id
  left join lateral (select a.id, a.name from ai_agents a where a.machine_id = m.id order by a.created_at limit 1) ag on true`;
export const machineSelect = sql`select ${machineColumns} ${machineFrom}`;

export function toMachineDto(r: MachineRow): MachineDto {
  // An office PC is its own "server": that technical row is not shown as a place the computer runs on.
  const phys = r.kind === 'physical';
  return {
    id: r.id,
    name: r.name,
    kind: r.kind,
    status: phys && !r.hostId ? 'stopped' : r.status,
    linked: !phys || !!r.hostId,
    os: r.os,
    vcpu: r.vcpu,
    ramMb: r.ramMb,
    diskGb: r.diskGb,
    hostId: phys ? null : r.hostId,
    hostName: phys ? null : r.hostName,
    location: r.location,
    templateId: r.templateId,
    owner: r.ownerId ? { userId: r.ownerId, name: r.ownerName ?? '' } : null,
    agent: r.agentId ? { id: r.agentId, name: r.agentName ?? '' } : null,
    accessCount: r.accessCount,
    backupMode: r.backupMode,
    lastBackupAt: r.lastBackupAt ? r.lastBackupAt.toISOString() : null,
    createdAt: r.createdAt.toISOString(),
  };
}

/** Machines a member may use: owned, granted (shared) or running one of their agents. */
export function memberVisible(userId: string): SQL {
  return sql`(m.owner_user_id = ${userId}
    or exists(select 1 from machine_access ma where ma.machine_id = m.id and ma.user_id = ${userId})
    or exists(select 1 from ai_agents a where a.machine_id = m.id and a.owner_user_id = ${userId}))`;
}

function visibility(ctx: Ctx, mine?: boolean): SQL | undefined {
  const u = userOf(ctx);
  return mine || !isStaff(u.role) ? memberVisible(u.userId) : undefined;
}

export async function loadMachineDto(ctx: Ctx, machineId: string): Promise<MachineDto> {
  const orgId = orgOf(ctx);
  const r = await one<MachineRow>(
    ctx.db,
    sql`${machineSelect} where m.id = ${machineId} and m.org_id = ${orgId} and ${visibility(ctx) ?? sql`true`}`,
  );
  if (!r) throw notFound('Machine');
  return toMachineDto(r);
}

type RawMachine = {
  id: string;
  orgId: string;
  name: string;
  kind: MachineKind;
  status: MachineStatus;
  hostId: string | null;
  ownerUserId: string | null;
  agentId: string | null;
  os: string;
  vcpu: number;
  ramMb: number;
  diskGb: number;
  externalRef: string | null;
  backupMode: MachineDto['backupMode'];
  meta: Record<string, unknown>;
};

const rawCols = sql`id, org_id as "orgId", name, kind, status, host_id as "hostId", owner_user_id as "ownerUserId", agent_id as "agentId",
  os, vcpu, ram_mb as "ramMb", disk_gb as "diskGb", external_ref as "externalRef", backup_mode as "backupMode", meta`;

async function rawMachine(db: Db, orgId: string, machineId: string, lock = false): Promise<RawMachine> {
  const r = await one<RawMachine>(
    db,
    lock
      ? sql`select ${rawCols} from machines where id = ${machineId} and org_id = ${orgId} for update`
      : sql`select ${rawCols} from machines where id = ${machineId} and org_id = ${orgId}`,
  );
  if (!r) throw notFound('Machine');
  return r;
}

async function canUseMachine(db: Db, m: RawMachine, userId: string): Promise<boolean> {
  if (m.ownerUserId === userId) return true;
  const r = await one<{ ok: boolean }>(
    db,
    sql`select exists(select 1 from machine_access where machine_id = ${m.id} and user_id = ${userId})
            or exists(select 1 from ai_agents where machine_id = ${m.id} and owner_user_id = ${userId}) as ok`,
  );
  return !!r?.ok;
}

// ---------------------------------------------------------------------------------------------
// Jobs & capacity
// ---------------------------------------------------------------------------------------------
export interface NewJob {
  orgId: string;
  hostId: string | null;
  machineId: string | null;
  batchId?: string | null;
  type:
    | JobDto['type']
    | 'create_vm'
    | 'start'
    | 'stop'
    | 'restart'
    | 'resize'
    | 'delete'
    | 'backup'
    | 'restore'
    | 'agent_action'
    | 'restore_file'
    | 'restore_vm';
  payload: Record<string, unknown>;
  createdBy: string | null;
}

/** Inserts jobs (one statement) and NOTIFYs pc_jobs once per host (delivered at commit). */
export async function createJobs(db: Db, jobs: NewJob[]): Promise<string[]> {
  if (jobs.length === 0) return [];
  const ids = jobs.map(() => newId('job'));
  await db.execute(
    sql`insert into jobs (id, org_id, host_id, machine_id, batch_id, type, payload, created_by) values ${sql.join(
      jobs.map(
        (j, i) =>
          sql`(${ids[i]}, ${j.orgId}, ${j.hostId}, ${j.machineId}, ${j.batchId ?? null}, ${j.type}::job_type, ${JSON.stringify(j.payload)}::jsonb, ${j.createdBy})`,
      ),
      sql`, `,
    )}`,
  );
  const hostIds = [...new Set(jobs.map((j) => j.hostId).filter((h): h is string => !!h))];
  for (const h of hostIds) await db.execute(sql`select pg_notify('pc_jobs', ${h})`);
  return ids;
}

export interface HostCapacity {
  id: string;
  name: string;
  status: string;
  ramMb: number;
  freeRamMb: number;
  freeDiskGb: number;
}

/** Locks the host row and computes free capacity (SPEC §4). */
export async function lockHostCapacity(db: Db, orgId: string, hostId: string): Promise<HostCapacity> {
  const h = await one<{ id: string; name: string; status: string; ramMb: number; diskGb: number; diskUsedGb: number }>(
    db,
    sql`select id, name, status, ram_mb as "ramMb", disk_gb as "diskGb", disk_used_gb as "diskUsedGb"
        from hosts where id = ${hostId} and org_id = ${orgId} and kind = 'server' for update`,
  );
  if (!h) throw notFound('Host');
  const used = await one<{ ram: number; pendingDisk: number }>(
    db,
    sql`select coalesce(sum(ram_mb) filter (where status <> 'deleting'), 0)::int as ram,
               coalesce(sum(disk_gb) filter (where status = 'creating'), 0)::int as "pendingDisk"
        from machines where host_id = ${hostId}`,
  );
  return {
    id: h.id,
    name: h.name,
    status: h.status,
    ramMb: h.ramMb,
    freeRamMb: h.ramMb - (used?.ram ?? 0),
    freeDiskGb: h.diskGb - h.diskUsedGb - (used?.pendingDisk ?? 0),
  };
}

function assertCapacity(cap: HostCapacity, ramMb: number, diskGb: number): void {
  if (ramMb > cap.freeRamMb || diskGb > cap.freeDiskGb) {
    throw new AppError('CAPACITY', 'Not enough free capacity on this server', {
      freeRamMb: Math.max(0, cap.freeRamMb),
      freeDiskGb: Math.max(0, cap.freeDiskGb),
      requestedRamMb: ramMb,
      requestedDiskGb: diskGb,
      hostId: cap.id,
    });
  }
}

export interface MachineSpec {
  name: string;
  kind: 'employee' | 'shared' | 'agent';
  ownerUserId: string | null;
  agentId?: string | null;
  accessUserIds?: string[];
}

/**
 * Creates machines (status creating) + create_vm jobs in one batch, after a capacity check.
 * Must run inside a transaction (ctx.db is a tx).
 */
export async function provisionMachines(
  c: Ctx,
  input: { specs: MachineSpec[]; templateId: string; size: SizeKey; hostId: string },
): Promise<{ batchId: string; machineIds: string[]; jobIds: string[] }> {
  const orgId = orgOf(c);
  const tpl = await one<{ id: string; name: string; os: string; sourceRef: string }>(
    c.db,
    sql`select id, name, os, source_ref as "sourceRef" from templates where id = ${input.templateId} and org_id = ${orgId}`,
  );
  if (!tpl) throw notFound('Template');
  const size = SIZES[input.size];
  const cap = await lockHostCapacity(c.db, orgId, input.hostId);
  const n = input.specs.length;
  assertCapacity(cap, size.ramMb * n, size.diskGb * n);
  const batchId = newId('bat');
  const machineIds = input.specs.map(() => newId('mch'));
  await c.db.execute(
    sql`insert into machines (id, org_id, name, kind, host_id, template_id, owner_user_id, agent_id, os, vcpu, ram_mb, disk_gb, status, backup_mode)
        values ${sql.join(
          input.specs.map(
            (s, i) =>
              sql`(${machineIds[i]}, ${orgId}, ${s.name}, ${s.kind}::machine_kind, ${input.hostId}, ${tpl.id}, ${s.ownerUserId}, ${s.agentId ?? null},
                   ${tpl.os}, ${size.vcpu}, ${size.ramMb}, ${size.diskGb}, 'creating', 'cloud')`,
          ),
          sql`, `,
        )}`,
  );
  const access = input.specs.flatMap((s, i) => (s.accessUserIds ?? []).map((u) => ({ m: machineIds[i] as string, u })));
  if (access.length) {
    await c.db.execute(
      sql`insert into machine_access (machine_id, user_id) values ${sql.join(
        access.map((a) => sql`(${a.m}, ${a.u})`),
        sql`, `,
      )} on conflict do nothing`,
    );
  }
  const actorId = c.actor.type === 'user' ? c.actor.userId : null;
  const jobIds = await createJobs(
    c.db,
    input.specs.map((s, i) => ({
      orgId,
      hostId: input.hostId,
      machineId: machineIds[i] as string,
      batchId,
      type: 'create_vm',
      payload: {
        machineId: machineIds[i],
        name: s.name,
        kind: s.kind,
        os: tpl.os,
        templateId: tpl.id,
        templateRef: tpl.sourceRef,
        vcpu: size.vcpu,
        ramMb: size.ramMb,
        diskGb: size.diskGb,
      },
      createdBy: actorId,
    })),
  );
  const base = actorFields(c);
  await writeAudit(
    c.db,
    input.specs.map((s, i) => ({
      ...base,
      ip: c.ip ?? null,
      action: 'machine.provision',
      targetType: 'machine',
      targetId: machineIds[i] as string,
      targetLabel: s.name,
      meta: {
        batchId,
        jobId: jobIds[i],
        size: input.size,
        hostId: input.hostId,
        hostName: cap.name,
        templateId: tpl.id,
        templateName: tpl.name,
        kind: s.kind,
      },
    })),
  );
  return { batchId, machineIds, jobIds };
}

async function activeMembers(
  db: Db,
  orgId: string,
  userIds: string[],
  allowInvited = false,
): Promise<{ userId: string; name: string }[]> {
  const unique = [...new Set(userIds)];
  if (unique.length === 0) return [];
  const found = await rows<{ userId: string; name: string }>(
    db,
    sql`select u.id as "userId", u.name from memberships m join users u on u.id = m.user_id
        where m.org_id = ${orgId} and m.user_id = any(${arr(unique)}::text[])
          and m.status ${allowInvited ? sql`in ('active', 'invited')` : sql`= 'active'`}`,
  );
  if (found.length !== unique.length) throw notFound('Member');
  return found;
}

// ---------------------------------------------------------------------------------------------
// View requests / desktop
// ---------------------------------------------------------------------------------------------
type ViewRow = {
  id: string;
  machineId: string;
  requesterId: string;
  requesterName: string;
  mode: 'view' | 'control';
  reason: string;
  status: ViewRequestDto['status'];
  expiresAt: Date;
  machineName?: string;
};
const viewSelect = sql`select v.id, v.machine_id as "machineId", v.requester_id as "requesterId", u.name as "requesterName",
  v.mode, v.reason, v.status, v.expires_at as "expiresAt", m.name as "machineName"
  from view_requests v join users u on u.id = v.requester_id join machines m on m.id = v.machine_id`;

const toViewDto = (r: ViewRow, now: Date): ViewRequestDto & { machineName?: string } => ({
  id: r.id,
  machineId: r.machineId,
  requester: { userId: r.requesterId, name: r.requesterName },
  mode: r.mode,
  reason: r.reason,
  status: (r.status === 'pending' || r.status === 'accepted') && r.expiresAt <= now ? 'expired' : r.status,
  expiresAt: r.expiresAt.toISOString(),
  ...(r.machineName !== undefined ? { machineName: r.machineName } : {}),
});

function connectionFor(
  m: RawMachine,
  mode: 'use' | 'view' | 'control',
  policies: Awaited<ReturnType<typeof loadPolicies>>,
) {
  const linux = /ubuntu|linux|debian/i.test(m.os);
  const type: 'rdp' | 'ssh' = linux && m.kind === 'agent' ? 'ssh' : 'rdp';
  const s = policies.session;
  // Never an address here: the gateway asks the machine's own server (its agent) to connect, and fills these in.
  const hostname = RELAY_HOSTNAME;
  const settings: Record<string, string | number | boolean> =
    type === 'ssh'
      ? { hostname, port: 22, 'disable-copy': !s.clipboardOut, 'disable-paste': !s.clipboardIn }
      : {
          hostname,
          port: 3389,
          security: 'any',
          'ignore-cert': true,
          'disable-copy': !s.clipboardOut,
          'disable-paste': !s.clipboardIn,
          'enable-drive': s.download || s.upload,
          'disable-download': !s.download,
          'disable-upload': !s.upload,
          'enable-printing': s.print,
          'resize-method': 'display-update',
        };
  if (mode === 'view') settings['read-only'] = true;
  return { type, settings };
}

// ---------------------------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------------------------
const listSchema = z.object({
  q: z.string().max(200).optional(),
  cursor: z.string().max(500).nullish(),
  limit: z.number().int().optional(),
  kind: z.enum(['employee', 'shared', 'agent', 'physical']).optional(),
  status: z.enum(['creating', 'running', 'stopped', 'error', 'deleting']).optional(),
  hostId: z.string().max(64).optional(),
  mine: z.boolean().optional(),
  ownerUserId: z.string().max(64).optional(),
});

type JobRow = {
  id: string;
  type: string;
  status: JobDto['status'];
  progress: number;
  step: string;
  machineId: string | null;
  hostId: string | null;
  batchId: string | null;
  error: string | null;
  errorCode: string | null;
  restoredTo: string | null;
  createdAt: Date;
  updatedAt: Date;
  _ck: string;
};
const toJobDto = (r: JobRow): JobDto => ({
  id: r.id,
  type: r.type,
  status: r.status,
  progress: r.progress,
  step: r.step,
  machineId: r.machineId,
  hostId: r.hostId,
  batchId: r.batchId,
  error: r.error,
  errorCode: r.errorCode ?? null,
  ...(r.restoredTo ? { restoredTo: r.restoredTo } : {}),
  createdAt: r.createdAt.toISOString(),
  updatedAt: r.updatedAt.toISOString(),
});

export const machines: MachineService = {
  async listMachines(ctx, q) {
    const p = parse(listSchema, q ?? {});
    const orgId = orgOf(ctx);
    const limit = clampLimit(p.limit);
    const cursor = decodeCursor(p.cursor);
    const base = where(
      sql`m.org_id = ${orgId}`,
      visibility(ctx, p.mine),
      p.status ? sql`m.status = ${p.status}::machine_status` : undefined,
      p.hostId ? sql`m.host_id = ${p.hostId}` : undefined,
      p.ownerUserId ? sql`m.owner_user_id = ${p.ownerUserId}` : undefined,
      searchWhere(sql`(m.search || ' ' || coalesce(u.search, '') || ' ' || coalesce(h.search, ''))`, p.q),
    );
    const withKind = where(base, p.kind ? sql`m.kind = ${p.kind}::machine_kind` : undefined);
    // Page + per-kind/status counts in one round trip (counts as a JSON scalar subquery, evaluated once).
    type CountRow = { kind: MachineKind; status: MachineStatus; n: number };
    const countsSql = sql`select coalesce(json_agg(x), '[]') from (
        select m.kind, m.status, count(*)::int as n from machines m
        left join users u on u.id = m.owner_user_id left join hosts h on h.id = m.host_id
        where ${base} group by m.kind, m.status) x`;
    const fetched = await rows<MachineRow & { __counts: CountRow[] }>(
      ctx.db,
      sql`select ${machineColumns}, (${countsSql}) as "__counts" ${machineFrom}
          where ${withKind} and ${keysetBefore(sql`m.created_at`, sql`m.id`, cursor) ?? sql`true`}
          order by m.created_at desc, m.id desc limit ${limit + 1}`,
    );
    let countRows = fetched[0]?.__counts;
    if (!countRows) {
      // Empty page: counts over the unfiltered kinds are still needed when a kind filter or cursor narrowed it.
      countRows =
        cursor || p.kind ? ((await one<{ c: CountRow[] }>(ctx.db, sql`select (${countsSql}) as c`))?.c ?? []) : [];
    }
    const counts: Record<MachineKind | 'all', number> = { all: 0, employee: 0, shared: 0, agent: 0, physical: 0 };
    let running = 0;
    for (const c of countRows) {
      counts[c.kind] += c.n;
      counts.all += c.n;
      if (c.status === 'running') running += c.n;
    }
    const total = p.kind ? counts[p.kind] : counts.all;
    return { ...toPage(fetched, limit, (r) => r.id, toMachineDto, total), counts, running };
  },

  async getMachine(ctx, machineId) {
    return loadMachineDto(ctx, parse(idSchema, machineId));
  },

  async getAccess(ctx, machineId) {
    await loadMachineDto(ctx, machineId);
    return rows(
      ctx.db,
      sql`select u.id as "userId", u.name, u.email from machine_access ma join users u on u.id = ma.user_id
          where ma.machine_id = ${machineId} order by u.name`,
    );
  },

  async provision(ctx, input) {
    requireAdmin(ctx);
    const p = parse(
      z.object({
        target: z.discriminatedUnion('type', [
          z.object({ type: z.literal('user'), userId: idSchema }),
          z.object({ type: z.literal('group'), groupId: idSchema }),
          z.object({ type: z.literal('shared'), name: machineNameSchema, userIds: z.array(idSchema).max(200) }),
          z.object({ type: z.literal('agent'), agentId: idSchema.optional(), name: machineNameSchema.optional() }),
        ]),
        templateId: idSchema,
        size: z.enum(['small', 'medium', 'large']),
        hostId: idSchema,
      }),
      input,
    );
    const orgId = orgOf(ctx);
    return inTx(ctx, async (c) => {
      const org = await loadOrg(c.db, orgId);
      const t = p.target;
      let specs: MachineSpec[];
      if (t.type === 'user') {
        const [u] = await activeMembers(c.db, orgId, [t.userId], true);
        specs = [{ name: defaultMachineName(u?.name ?? '', org.locale), kind: 'employee', ownerUserId: t.userId }];
      } else if (t.type === 'group') {
        const g = await one<{ id: string }>(
          c.db,
          sql`select id from groups where id = ${t.groupId} and org_id = ${orgId}`,
        );
        if (!g) throw notFound('Group');
        const members = await rows<{ userId: string; name: string }>(
          c.db,
          sql`select u.id as "userId", u.name from group_members gm join users u on u.id = gm.user_id
              join memberships m on m.user_id = gm.user_id and m.org_id = ${orgId}
              where gm.group_id = ${t.groupId} and m.status in ('active', 'invited') order by u.name`,
        );
        if (members.length === 0) throw new AppError('VALIDATION', 'This group has no members', { field: 'target' });
        specs = members.map((u) => ({
          name: defaultMachineName(u.name, org.locale),
          kind: 'employee',
          ownerUserId: u.userId,
        }));
      } else if (t.type === 'shared') {
        await activeMembers(c.db, orgId, t.userIds);
        specs = [{ name: t.name, kind: 'shared', ownerUserId: null, accessUserIds: [...new Set(t.userIds)] }];
      } else {
        let agent: { id: string; name: string; machineId: string | null } | undefined;
        if (t.agentId) {
          agent = await one(
            c.db,
            sql`select id, name, machine_id as "machineId" from ai_agents where id = ${t.agentId} and org_id = ${orgId} for update`,
          );
          if (!agent) throw notFound('Agent');
          if (agent.machineId)
            throw new AppError('CONFLICT', 'This agent already has a machine', { reason: 'agent_has_machine' });
        }
        const name = t.name ?? (agent ? `AI-${agent.name}`.slice(0, 40) : 'AI agent');
        specs = [{ name, kind: 'agent', ownerUserId: null, agentId: agent?.id ?? null }];
      }
      const res = await provisionMachines(c, { specs, templateId: p.templateId, size: p.size, hostId: p.hostId });
      if (t.type === 'agent' && t.agentId) {
        await c.db.execute(
          sql`update ai_agents set machine_id = ${res.machineIds[0]} where id = ${t.agentId} and org_id = ${orgId}`,
        );
      }
      return res;
    });
  },

  async assignOwner(ctx, machineId, userId) {
    requireAdmin(ctx);
    const orgId = orgOf(ctx);
    const to = parse(idSchema.nullable(), userId);
    return inTx(ctx, async (c) => {
      const m = await rawMachine(c.db, orgId, parse(idSchema, machineId), true);
      if (m.kind !== 'physical')
        throw new AppError('VALIDATION', 'Only office PCs can be reassigned here', { reason: 'not_physical' });
      const [next] = to ? await activeMembers(c.db, orgId, [to]) : [];
      if (m.ownerUserId === to) return loadMachineDto(c, m.id);
      // A new person never inherits the previous person's running consent.
      await c.db.execute(
        sql`update view_requests set status = 'ended' where machine_id = ${m.id} and status in ('pending', 'accepted')`,
      );
      await c.db.execute(sql`update machines set owner_user_id = ${to} where id = ${m.id}`);
      await recordAudit(c, {
        action: 'machine.assign',
        targetType: 'machine',
        targetId: m.id,
        targetLabel: m.name,
        meta: { from: m.ownerUserId, to, name: next?.name ?? '' },
      });
      return loadMachineDto(c, m.id);
    });
  },

  async power(ctx, machineIds, action) {
    const u = userOf(ctx);
    const orgId = orgOf(ctx);
    const ids = parse(z.array(idSchema).min(1).max(100), machineIds);
    const act = parse(z.enum(['start', 'stop', 'restart']), action);
    const unique = [...new Set(ids)];
    return inTx(ctx, async (c) => {
      const ms = await rows<RawMachine>(
        c.db,
        sql`select ${rawCols} from machines where org_id = ${orgId} and id = any(${arr(unique)}::text[]) for update`,
      );
      if (ms.length !== unique.length) throw notFound('Machine');
      if (!isStaff(u.role)) {
        for (const m of ms) if (!(await canUseMachine(c.db, m, u.userId))) throw notFound('Machine');
      }
      for (const m of ms) {
        if (m.kind === 'physical' || !m.hostId)
          throw new AppError('VALIDATION', 'Physical PCs are powered on site', { reason: 'physical', machineId: m.id });
        if (m.status === 'creating' || m.status === 'deleting') {
          throw new AppError('CONFLICT', 'Machine is busy', { reason: `machine_${m.status}`, machineId: m.id });
        }
      }
      const batchId = ms.length > 1 ? newId('bat') : null;
      const jobIds = await createJobs(
        c.db,
        ms.map((m) => ({
          orgId,
          hostId: m.hostId,
          machineId: m.id,
          batchId,
          type: act,
          payload: { machineId: m.id, externalRef: m.externalRef },
          createdBy: u.userId,
        })),
      );
      const base = actorFields(c);
      await writeAudit(
        c.db,
        ms.map((m, i) => ({
          ...base,
          ip: c.ip ?? null,
          action: 'machine.power',
          targetType: 'machine',
          targetId: m.id,
          targetLabel: m.name,
          meta: { action: act, jobId: jobIds[i] },
        })),
      );
      return { jobIds };
    });
  },

  async resize(ctx, machineId, size) {
    requireAdmin(ctx);
    const orgId = orgOf(ctx);
    const sz = parse(z.enum(['small', 'medium', 'medium_plus', 'large']), size);
    return inTx(ctx, async (c) => {
      const m = await rawMachine(c.db, orgId, parse(idSchema, machineId), true);
      if (m.kind === 'physical' || !m.hostId)
        throw new AppError('VALIDATION', 'Physical PCs cannot be resized', { reason: 'physical' });
      if (m.status === 'creating' || m.status === 'deleting')
        throw new AppError('CONFLICT', 'Machine is busy', { reason: `machine_${m.status}` });
      const target = SIZES[sz];
      const diskGb = Math.max(m.diskGb, target.diskGb); // disks never shrink
      const cap = await lockHostCapacity(c.db, orgId, m.hostId);
      assertCapacity(cap, Math.max(0, target.ramMb - m.ramMb), Math.max(0, diskGb - m.diskGb));
      await c.db.execute(
        sql`update machines set vcpu = ${target.vcpu}, ram_mb = ${target.ramMb}, disk_gb = ${diskGb} where id = ${m.id}`,
      );
      const [jobId] = await createJobs(c.db, [
        {
          orgId,
          hostId: m.hostId,
          machineId: m.id,
          type: 'resize',
          payload: {
            machineId: m.id,
            externalRef: m.externalRef,
            vcpu: target.vcpu,
            ramMb: target.ramMb,
            diskGb,
            prev: { vcpu: m.vcpu, ramMb: m.ramMb, diskGb: m.diskGb },
          },
          createdBy: userOf(c).userId,
        },
      ]);
      await recordAudit(c, {
        action: 'machine.resize',
        targetType: 'machine',
        targetId: m.id,
        targetLabel: m.name,
        meta: {
          size: sz,
          from: { vcpu: m.vcpu, ramMb: m.ramMb, diskGb: m.diskGb },
          to: { vcpu: target.vcpu, ramMb: target.ramMb, diskGb },
          jobId,
        },
      });
      return { jobId: jobId as string };
    });
  },

  async rename(ctx, machineId, name) {
    const u = userOf(ctx);
    const orgId = orgOf(ctx);
    const n = parse(machineNameSchema, name);
    return inTx(ctx, async (c) => {
      const m = await rawMachine(c.db, orgId, parse(idSchema, machineId), true);
      if (!isAdmin(u.role) && m.ownerUserId !== u.userId) {
        if (isStaff(u.role) || (await canUseMachine(c.db, m, u.userId)))
          throw new AppError('FORBIDDEN', 'Only admins or the owner can rename');
        throw notFound('Machine');
      }
      await c.db.execute(sql`update machines set name = ${n} where id = ${m.id}`);
      await recordAudit(c, {
        action: 'machine.rename',
        targetType: 'machine',
        targetId: m.id,
        targetLabel: n,
        meta: { from: m.name },
      });
      return loadMachineDto(c, m.id);
    });
  },

  async remove(ctx, machineId, confirmName) {
    requireAdmin(ctx);
    const orgId = orgOf(ctx);
    return inTx(ctx, async (c) => {
      const m = await rawMachine(c.db, orgId, parse(idSchema, machineId), true);
      if (typeof confirmName !== 'string' || cleanName(confirmName) !== m.name) {
        throw new AppError('VALIDATION', 'Type the machine name to confirm', { field: 'confirmName' });
      }
      if (m.status === 'deleting')
        throw new AppError('CONFLICT', 'Machine is already being deleted', { reason: 'machine_deleting' });
      await c.db.execute(
        sql`update jobs set status = 'cancelled', updated_at = now() where machine_id = ${m.id} and status = 'queued'`,
      );
      await c.db.execute(sql`update ai_agents set machine_id = null where machine_id = ${m.id} and org_id = ${orgId}`);
      const running = await one<{ n: number }>(
        c.db,
        sql`select count(*)::int as n from jobs where machine_id = ${m.id} and status = 'running'`,
      );
      let jobId: string | null = null;
      if (m.kind === 'physical' || !m.hostId || (!m.externalRef && (running?.n ?? 0) === 0)) {
        await c.db.execute(sql`delete from machines where id = ${m.id}`);
        // An office PC's agent has nothing else to do: revoke its token (the gateway drops the connection).
        if (m.kind === 'physical' && m.hostId)
          await c.db.execute(sql`delete from hosts where id = ${m.hostId} and kind = 'pc'`);
      } else {
        await c.db.execute(sql`update machines set status = 'deleting' where id = ${m.id}`);
        [jobId = null] = await createJobs(c.db, [
          {
            orgId,
            hostId: m.hostId,
            machineId: m.id,
            type: 'delete',
            payload: { machineId: m.id, externalRef: m.externalRef },
            createdBy: userOf(c).userId,
          },
        ]);
      }
      await recordAudit(c, {
        action: 'machine.delete',
        targetType: 'machine',
        targetId: m.id,
        targetLabel: m.name,
        meta: { kind: m.kind, jobId },
      });
      return { jobId };
    });
  },

  async setAccess(ctx, machineId, userIds) {
    requireAdmin(ctx);
    const orgId = orgOf(ctx);
    const ids = parse(z.array(idSchema).max(500), userIds);
    await inTx(ctx, async (c) => {
      const m = await rawMachine(c.db, orgId, parse(idSchema, machineId), true);
      if (m.kind !== 'shared')
        throw new AppError('VALIDATION', 'Only shared machines have an access list', { reason: 'not_shared' });
      const members = await activeMembers(c.db, orgId, ids);
      const before = await rows<{ userId: string }>(
        c.db,
        sql`select user_id as "userId" from machine_access where machine_id = ${m.id}`,
      );
      await c.db.execute(sql`delete from machine_access where machine_id = ${m.id}`);
      if (members.length) {
        await c.db.execute(
          sql`insert into machine_access (machine_id, user_id) values ${sql.join(
            members.map((u) => sql`(${m.id}, ${u.userId})`),
            sql`, `,
          )}`,
        );
      }
      const prev = new Set(before.map((b) => b.userId));
      const next = new Set(members.map((u) => u.userId));
      for (const gone of prev)
        if (!next.has(gone)) await c.db.execute(sql`select pg_notify('pc_desktop', ${`access:${m.id}:${gone}`})`);
      await recordAudit(c, {
        action: 'machine.access',
        targetType: 'machine',
        targetId: m.id,
        targetLabel: m.name,
        meta: { added: [...next].filter((x) => !prev.has(x)), removed: [...prev].filter((x) => !next.has(x)) },
      });
    });
  },

  async listTemplates(ctx): Promise<TemplateDto[]> {
    userOf(ctx);
    const orgId = orgOf(ctx);
    return rows<TemplateDto>(
      ctx.db,
      sql`select t.id, t.name, t.os, t.apps, t.for_agents as "forAgents",
                 (select count(*)::int from machines m where m.template_id = t.id and m.status <> 'deleting') as "usedBy"
          from templates t where t.org_id = ${orgId} order by t.for_agents asc, t.created_at asc, t.name asc`,
    );
  },

  async createTemplate(ctx, input) {
    requireAdmin(ctx);
    const orgId = orgOf(ctx);
    const p = parse(
      z.object({
        name: z.string().transform(cleanName).pipe(z.string().min(1).max(60)),
        os: z.string().trim().min(1).max(80),
        apps: z.string().trim().max(500),
        forAgents: z.boolean(),
        sourceRef: z.string().trim().max(500),
      }),
      input,
    );
    const id = newId('tpl');
    return inTx(ctx, async (c) => {
      await c.db.execute(
        sql`insert into templates (id, org_id, name, os, apps, for_agents, source_ref) values (${id}, ${orgId}, ${p.name}, ${p.os}, ${p.apps}, ${p.forAgents}, ${p.sourceRef})`,
      );
      await recordAudit(c, {
        action: 'template.create',
        targetType: 'template',
        targetId: id,
        targetLabel: p.name,
        meta: { os: p.os, forAgents: p.forAgents },
      });
      return { id, name: p.name, os: p.os, apps: p.apps, forAgents: p.forAgents, usedBy: 0 };
    });
  },

  async grantDesktop(ctx, machineId, opts): Promise<DesktopGrant> {
    const u = userOf(ctx);
    const orgId = orgOf(ctx);
    const now = nowOf(ctx);
    const vrId = opts?.viewRequestId ? parse(idSchema, opts.viewRequestId) : null;
    const mid = parse(idSchema, machineId);
    // Network policy (session.from): desktops open only from the office networks — for every role. Settings and the
    // rest of the console stay reachable so owners/admins can never lock themselves out of fixing the policy.
    const net = (await loadPolicies(ctx.db, orgId)).session;
    if (net.from !== 'anywhere' && !ipInCidrs(ctx.ip, net.officeCidrs)) {
      const target = await one<{ name: string }>(
        ctx.db,
        sql`select name from machines where id = ${mid} and org_id = ${orgId}`,
      );
      await recordAudit(ctx, {
        action: 'desktop.open',
        targetType: 'machine',
        targetId: target ? mid : null,
        targetLabel: target?.name ?? '',
        result: 'blocked',
        meta: { reason: 'network', from: net.from },
      });
      throw new AppError('POLICY', 'Computers can only be opened from the office network', {
        reason: 'network',
        from: net.from,
        ip: ctx.ip ?? null,
      });
    }
    return inTx(ctx, async (c) => {
      const m = await rawMachine(c.db, orgId, mid);
      const staff = isStaff(u.role);
      let mode: DesktopGrant['mode'] | null = null;
      let usedRequest: string | null = null;
      let viewUntil: number | null = null;
      if (m.kind === 'employee' || m.kind === 'physical') {
        if (m.ownerUserId === u.userId) mode = 'use';
        else if (!staff) throw notFound('Machine');
        else {
          if (!vrId)
            throw new AppError('CONSENT_REQUIRED', "The machine's user must accept a view request first", {
              machineId: m.id,
            });
          const vr = await one<{
            status: string;
            mode: 'view' | 'control';
            expiresAt: Date;
            requesterId: string;
            machineId: string;
          }>(
            c.db,
            sql`select status, mode, expires_at as "expiresAt", requester_id as "requesterId", machine_id as "machineId"
                from view_requests where id = ${vrId} and org_id = ${orgId}`,
          );
          if (
            !vr ||
            vr.machineId !== m.id ||
            vr.requesterId !== u.userId ||
            vr.status !== 'accepted' ||
            vr.expiresAt <= now
          ) {
            throw new AppError('CONSENT_REQUIRED', 'No accepted view request for this machine', { machineId: m.id });
          }
          mode = vr.mode;
          usedRequest = vrId;
          viewUntil = vr.expiresAt.getTime();
        }
      } else if (m.kind === 'shared') {
        if (await canUseMachine(c.db, m, u.userId)) mode = 'use';
        else if (staff) mode = 'view';
        else throw notFound('Machine');
      } else {
        // agent machine: the agent's owner may take over; staff watch.
        const owns = await one<{ ok: boolean }>(
          c.db,
          sql`select exists(select 1 from ai_agents where machine_id = ${m.id} and owner_user_id = ${u.userId}) as ok`,
        );
        if (owns?.ok) mode = 'control';
        else if (staff) mode = 'view';
        else throw notFound('Machine');
      }
      // Requested mode (additive): 'view' is always allowed once any access is; 'control' needs control/use rights.
      if (opts?.mode === 'view') mode = 'view';
      else if (opts?.mode === 'control' && mode === 'view')
        throw new AppError('FORBIDDEN', 'Only the person in charge can take control', {
          reason: 'control_not_allowed',
        });
      if (m.status !== 'running')
        throw new AppError('CONFLICT', 'Machine is not running', { reason: `machine_${m.status}` });
      const h = m.hostId
        ? await one<{ status: string }>(c.db, sql`select status from hosts where id = ${m.hostId}`)
        : undefined;
      if (!h || !m.externalRef)
        throw new AppError('CONFLICT', 'The Private Compute app is not installed on this computer', {
          reason: 'agent_missing',
        });
      if (h.status === 'offline')
        throw new AppError('CONFLICT', "This computer's server is offline", { reason: 'host_offline' });
      const policies = await loadPolicies(c.db, orgId);
      const expiresAt = new Date(now.getTime() + DESKTOP_TOKEN_TTL_MS);
      const payload: DesktopTokenPayload = {
        connection: connectionFor(m, mode, policies),
        machineId: m.id,
        hostId: m.hostId,
        userId: u.userId,
        orgId,
        mode,
        viewRequestId: usedRequest,
        machineRef: m.externalRef,
        sid: ctx.sessionId ?? null,
        until: viewUntil,
        joinOnly: usedRequest !== null,
        exp: expiresAt.getTime(),
        jti: newId('dsk'),
      };
      const watermark = policies.session.watermark
        ? `${u.label} · ${now.toISOString().slice(0, 16).replace('T', ' ')} UTC`
        : null;
      await recordAudit(c, {
        action: 'desktop.open',
        targetType: 'machine',
        targetId: m.id,
        targetLabel: m.name,
        meta: {
          mode,
          viewRequestId: usedRequest,
          kind: m.kind,
          consent: usedRequest ? 'accepted' : mode === 'use' ? 'owner' : 'not_required',
        },
      });
      return {
        token: encryptDesktopToken(payload),
        wsUrl: `${env.gatewayPublicWs}/v1/desktop`,
        expiresAt: expiresAt.toISOString(),
        mode,
        watermark,
      };
    });
  },

  async requestView(ctx, machineId, input) {
    const u = requireStaff(ctx);
    const orgId = orgOf(ctx);
    const p = parse(
      z.object({ mode: z.enum(['view', 'control']), reason: z.string().trim().max(300).default('') }),
      input ?? {},
    );
    const now = nowOf(ctx);
    return inTx(ctx, async (c) => {
      const m = await rawMachine(c.db, orgId, parse(idSchema, machineId));
      if ((m.kind !== 'employee' && m.kind !== 'physical') || !m.ownerUserId || m.ownerUserId === u.userId) {
        throw new AppError('VALIDATION', 'This machine does not need a view request', { reason: 'no_consent_needed' });
      }
      await c.db.execute(
        sql`update view_requests set status = 'expired' where machine_id = ${m.id} and requester_id = ${u.userId} and status = 'pending'`,
      );
      const id = newId('vrq');
      await c.db.execute(
        sql`insert into view_requests (id, org_id, machine_id, requester_id, mode, reason, status, expires_at)
            values (${id}, ${orgId}, ${m.id}, ${u.userId}, ${p.mode}, ${p.reason}, 'pending', ${new Date(now.getTime() + VIEW_REQUEST_TTL_MS)})`,
      );
      await c.db.execute(
        sql`select pg_notify('pc_view_requests', ${JSON.stringify({ id, machineId: m.id, ownerUserId: m.ownerUserId })})`,
      );
      const owner = await one<{ email: string; locale: string }>(
        c.db,
        sql`select email, locale from users where id = ${m.ownerUserId}`,
      );
      if (owner) {
        const lang = owner.locale === 'en' ? 'en' : 'vi';
        const mail = MAIL.viewRequest(lang, {
          requester: u.label,
          machine: m.name,
          mode: p.mode,
          reason: p.reason,
          url: `${env.appUrl}/${lang}/me?request=${id}`,
        });
        await queueEmail(c.db, { to: owner.email, ...mail, meta: { kind: 'view_request', orgId, requestId: id } });
      }
      await recordAudit(c, {
        action: 'view.request',
        targetType: 'machine',
        targetId: m.id,
        targetLabel: m.name,
        meta: { requestId: id, mode: p.mode, reason: p.reason },
      });
      const r = await one<ViewRow>(c.db, sql`${viewSelect} where v.id = ${id}`);
      if (!r) throw new AppError('INTERNAL', 'View request missing');
      return toViewDto(r, now);
    });
  },

  async decideView(ctx, requestId, decision) {
    const u = userOf(ctx);
    const orgId = orgOf(ctx);
    const d = parse(z.enum(['accept', 'deny']), decision);
    const now = nowOf(ctx);
    return inTx(ctx, async (c) => {
      const r = await one<ViewRow & { ownerUserId: string | null }>(
        c.db,
        sql`${viewSelect} where v.id = ${parse(idSchema, requestId)} and v.org_id = ${orgId} for update of v`,
      );
      if (!r) throw notFound('View request');
      const owner = await one<{ ownerUserId: string | null }>(
        c.db,
        sql`select owner_user_id as "ownerUserId" from machines where id = ${r.machineId}`,
      );
      if (owner?.ownerUserId !== u.userId) {
        if (r.requesterId === u.userId || isStaff(u.role))
          throw new AppError('FORBIDDEN', "Only the machine's user can decide");
        throw notFound('View request');
      }
      if (r.status !== 'pending')
        throw new AppError('CONFLICT', 'This request was already answered', { reason: `request_${r.status}` });
      if (r.expiresAt <= now) {
        await c.db.execute(sql`update view_requests set status = 'expired' where id = ${r.id}`);
        throw new AppError('CONFLICT', 'This request has expired', { reason: 'request_expired' });
      }
      const status = d === 'accept' ? 'accepted' : 'denied';
      const expiresAt = d === 'accept' ? new Date(now.getTime() + VIEW_SESSION_TTL_MS) : r.expiresAt;
      await c.db.execute(
        sql`update view_requests set status = ${status}::view_status, decided_at = ${now}, expires_at = ${expiresAt} where id = ${r.id}`,
      );
      await recordAudit(c, {
        action: d === 'accept' ? 'view.accept' : 'view.deny',
        targetType: 'machine',
        targetId: r.machineId,
        targetLabel: r.machineName ?? '',
        meta: { requestId: r.id, requester: r.requesterName, requesterId: r.requesterId, mode: r.mode },
      });
      return toViewDto({ ...r, status, expiresAt }, now);
    });
  },

  async endView(ctx, requestId) {
    const u = userOf(ctx);
    const orgId = orgOf(ctx);
    await inTx(ctx, async (c) => {
      const r = await one<ViewRow & { ownerUserId: string | null }>(
        c.db,
        sql`select v.id, v.machine_id as "machineId", v.requester_id as "requesterId", v.status, v.mode, m.name as "machineName",
                   m.owner_user_id as "ownerUserId"
            from view_requests v join machines m on m.id = v.machine_id
            where v.id = ${parse(idSchema, requestId)} and v.org_id = ${orgId} for update of v`,
      );
      if (!r) throw notFound('View request');
      if (r.requesterId !== u.userId && r.ownerUserId !== u.userId && !isAdmin(u.role)) {
        if (isStaff(u.role))
          throw new AppError('FORBIDDEN', 'Only the requester or the machine user can end this view');
        throw notFound('View request');
      }
      if (r.status !== 'pending' && r.status !== 'accepted') return;
      await c.db.execute(
        sql`update view_requests set status = 'ended', expires_at = least(expires_at, now()) where id = ${r.id}`,
      );
      await recordAudit(c, {
        action: 'view.end',
        targetType: 'machine',
        targetId: r.machineId,
        targetLabel: r.machineName ?? '',
        meta: { requestId: r.id },
      });
    });
  },

  async getViewRequest(ctx, requestId) {
    const u = userOf(ctx);
    const orgId = orgOf(ctx);
    const now = nowOf(ctx);
    const r = await one<ViewRow & { ownerUserId: string | null }>(
      ctx.db,
      sql`select v.id, v.machine_id as "machineId", v.requester_id as "requesterId", u.name as "requesterName", v.mode, v.reason, v.status,
                 v.expires_at as "expiresAt", m.name as "machineName", m.owner_user_id as "ownerUserId"
          from view_requests v join users u on u.id = v.requester_id join machines m on m.id = v.machine_id
          where v.id = ${parse(idSchema, requestId)} and v.org_id = ${orgId}`,
    );
    if (!r || (r.requesterId !== u.userId && r.ownerUserId !== u.userId && !isStaff(u.role)))
      throw notFound('View request');
    return toViewDto(r, now);
  },

  async listPendingViewRequestsForMe(ctx, opts) {
    const u = userOf(ctx);
    const orgId = orgOf(ctx);
    const now = nowOf(ctx);
    const r = await rows<ViewRow>(
      ctx.db,
      sql`${viewSelect} where v.org_id = ${orgId} and m.owner_user_id = ${u.userId} and v.status in ('pending', ${opts?.active ? 'accepted' : 'pending'}) and v.expires_at > ${now}
          order by v.created_at desc limit 20`,
    );
    return r.map((x) => toViewDto(x, now));
  },

  async listJobs(ctx, q) {
    const u = userOf(ctx);
    const orgId = orgOf(ctx);
    const p = parse(
      z.object({
        q: z.string().optional(),
        cursor: z.string().max(500).nullish(),
        limit: z.number().int().optional(),
        batchId: z.string().max(64).optional(),
        machineId: z.string().max(64).optional(),
        status: z.enum(['queued', 'running', 'succeeded', 'failed', 'cancelled']).optional(),
      }),
      q ?? {},
    );
    const limit = clampLimit(p.limit);
    const cursor = decodeCursor(p.cursor);
    const filters = where(
      sql`j.org_id = ${orgId}`,
      p.batchId ? sql`j.batch_id = ${p.batchId}` : undefined,
      p.machineId ? sql`j.machine_id = ${p.machineId}` : undefined,
      p.status ? sql`j.status = ${p.status}::job_status` : undefined,
      isStaff(u.role)
        ? undefined
        : sql`exists(select 1 from machines m where m.id = j.machine_id and ${memberVisible(u.userId)})`,
    );
    const [fetched, total] = await Promise.all([
      rows<JobRow>(
        ctx.db,
        sql`select j.id, j.type, j.status, j.progress, j.step, j.machine_id as "machineId", j.host_id as "hostId", j.batch_id as "batchId",
                   j.error, j.error_code as "errorCode", j.result->>'restoredTo' as "restoredTo", j.created_at as "createdAt", j.updated_at as "updatedAt", j.created_at::text as _ck
            from jobs j where ${filters} and ${keysetBefore(sql`j.created_at`, sql`j.id`, cursor) ?? sql`true`}
            order by j.created_at desc, j.id desc limit ${limit + 1}`,
      ),
      one<{ n: number }>(ctx.db, sql`select count(*)::int as n from jobs j where ${filters}`),
    ]);
    return toPage(fetched, limit, (r) => r.id, toJobDto, total?.n ?? 0);
  },

  async updateJobFromHost(db, hostId, update) {
    const p = parse(
      z.object({
        jobId: idSchema,
        status: z.enum(['queued', 'running', 'succeeded', 'failed', 'cancelled']),
        progress: z.number().min(0).max(100),
        step: z.string().max(200).default(''),
        error: z.string().max(2000).optional(),
        errorCode: z.string().max(40).optional(),
        result: z.record(z.string(), z.unknown()).optional(),
      }),
      update,
    );
    // Stable failure reason: unknown codes become INTERNAL; a failure without any code stays null (older agents).
    const errorCode = p.status === 'failed' || p.status === 'cancelled' ? normalizeJobErrorCode(p.errorCode) : null;
    await dbTx(db, async (tx) => {
      const j = await one<{
        id: string;
        orgId: string;
        type: string;
        status: string;
        machineId: string | null;
        payload: Record<string, unknown>;
        hostName: string;
      }>(
        tx,
        sql`select j.id, j.org_id as "orgId", j.type, j.status, j.machine_id as "machineId", j.payload, h.name as "hostName"
            from jobs j join hosts h on h.id = j.host_id
            where j.id = ${p.jobId} and j.host_id = ${hostId} for update of j`,
      );
      if (!j) throw notFound('Job');
      if (j.status === 'succeeded' || j.status === 'failed' || j.status === 'cancelled') return; // idempotent
      const status = p.status === 'queued' ? 'running' : p.status;
      const terminal = status === 'succeeded' || status === 'failed' || status === 'cancelled';
      await tx.execute(
        sql`update jobs set status = ${status}::job_status, progress = ${terminal && status === 'succeeded' ? 100 : Math.round(p.progress)},
              step = ${p.step}, error = ${p.error ?? null}, error_code = ${errorCode}, result = ${p.result ? JSON.stringify(p.result) : null}::jsonb, updated_at = now()
            where id = ${j.id}`,
      );
      if (!terminal) return;
      const ok = status === 'succeeded';
      const m = j.machineId
        ? await one<{ id: string; name: string; status: string }>(
            tx,
            sql`select id, name, status from machines where id = ${j.machineId} for update`,
          )
        : undefined;
      const extRef = typeof p.result?.externalRef === 'string' ? p.result.externalRef : null;
      if (m) {
        switch (j.type) {
          case 'create_vm':
            await tx.execute(
              ok
                ? sql`update machines set status = 'running', external_ref = coalesce(${extRef}, external_ref) where id = ${m.id}`
                : sql`update machines set status = 'error' where id = ${m.id}`,
            );
            break;
          case 'start':
          case 'restart':
            if (ok)
              await tx.execute(sql`update machines set status = 'running' where id = ${m.id} and status <> 'deleting'`);
            break;
          case 'stop':
            if (ok)
              await tx.execute(sql`update machines set status = 'stopped' where id = ${m.id} and status <> 'deleting'`);
            break;
          case 'resize': {
            const prev = j.payload.prev as { vcpu?: number; ramMb?: number; diskGb?: number } | undefined;
            if (ok)
              await tx.execute(sql`update machines set status = 'running' where id = ${m.id} and status <> 'deleting'`);
            else if (prev?.ramMb) {
              await tx.execute(
                sql`update machines set vcpu = ${prev.vcpu ?? 2}, ram_mb = ${prev.ramMb}, disk_gb = ${prev.diskGb ?? 80} where id = ${m.id}`,
              );
            }
            break;
          }
          case 'delete':
            if (ok) {
              await tx.execute(sql`update ai_agents set machine_id = null where machine_id = ${m.id}`);
              await tx.execute(sql`delete from machines where id = ${m.id}`);
            } else await tx.execute(sql`update machines set status = 'error' where id = ${m.id}`);
            break;
          case 'backup': {
            const backupId = typeof j.payload.backupId === 'string' ? j.payload.backupId : null;
            const sizeBytes = Number(p.result?.sizeBytes ?? 0) || 0;
            const location = ok && typeof p.result?.location === 'string' ? p.result.location.slice(0, 1000) : null;
            if (backupId) {
              await tx.execute(
                sql`update backups set status = ${ok ? 'ok' : 'failed'}, finished_at = now(), size_bytes = ${sizeBytes},
                      offsite = ${p.result?.offsite === true || j.payload.offsite === true}, location = ${location}
                    where id = ${backupId}`,
              );
            }
            if (ok) await tx.execute(sql`update machines set last_backup_at = now() where id = ${m.id}`);
            break;
          }
          case 'restore_vm':
          case 'restore_file':
            await applyRestoreJobResult(tx, j, ok, { step: p.step, result: p.result });
            break;
        }
      }
      await writeAudit(tx, [
        {
          orgId: j.orgId,
          actorType: 'host',
          actorId: hostId,
          actorLabel: j.hostName,
          action: `job.${j.type}`,
          targetType: m ? 'machine' : 'job',
          targetId: m?.id ?? j.id,
          targetLabel: m?.name ?? j.id,
          result: ok ? 'ok' : 'failed',
          meta: {
            jobId: j.id,
            status,
            ...(p.error ? { error: p.error.slice(0, 500) } : {}),
            ...(errorCode ? { errorCode } : {}),
          },
        },
      ]);
    });
  },

  async claimJobsForHost(db, hostId, limit) {
    const n = Math.min(100, Math.max(1, Math.trunc(Number(limit) || 1)));
    const r = await rows<{
      id: string;
      type: string;
      machineId: string | null;
      payload: Record<string, unknown>;
      createdAt: Date;
    }>(
      db,
      sql`update jobs set status = 'running', updated_at = now()
          where id in (select id from jobs where host_id = ${hostId} and status = 'queued'
                       order by created_at, id limit ${n} for update skip locked)
          returning id, type, machine_id as "machineId", payload, created_at as "createdAt"`,
    );
    return r
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id))
      .map(({ createdAt: _c, ...j }) => j);
  },

  async purgeScheduledDeletions(db) {
    return dbTx(db, async (tx) => {
      const due = await rows<RawMachine>(
        tx,
        sql`select ${rawCols} from machines where delete_after is not null and delete_after < now() and status <> 'deleting'
            order by delete_after limit 200 for update skip locked`,
      );
      if (due.length === 0) return { machineIds: [] };
      const ids = due.map((m) => m.id);
      await tx.execute(
        sql`update jobs set status = 'cancelled', updated_at = now() where machine_id = any(${arr(ids)}::text[]) and status = 'queued'`,
      );
      await tx.execute(sql`update ai_agents set machine_id = null where machine_id = any(${arr(ids)}::text[])`);
      const vms = due.filter((m) => m.kind !== 'physical' && m.hostId && m.externalRef);
      const direct = due.filter((m) => !vms.includes(m));
      if (direct.length)
        await tx.execute(sql`delete from machines where id = any(${arr(direct.map((m) => m.id))}::text[])`);
      if (vms.length) {
        await tx.execute(
          sql`update machines set status = 'deleting' where id = any(${arr(vms.map((m) => m.id))}::text[])`,
        );
        await createJobs(
          tx,
          vms.map((m) => ({
            orgId: m.orgId,
            hostId: m.hostId,
            machineId: m.id,
            type: 'delete' as const,
            payload: { machineId: m.id, externalRef: m.externalRef, reason: 'offboard_30d' },
            createdBy: null,
          })),
        );
      }
      await writeAudit(
        tx,
        due.map((m) => ({
          orgId: m.orgId,
          actorType: 'system' as const,
          actorId: null,
          actorLabel: 'system',
          action: 'machine.delete',
          targetType: 'machine',
          targetId: m.id,
          targetLabel: m.name,
          meta: { reason: 'offboard_30d', kind: m.kind },
        })),
      );
      return { machineIds: ids };
    });
  },

  async requeueStaleJobs(db, olderThanMs) {
    const r = await rows<{ id: string; hostId: string }>(
      db,
      sql`update jobs set status = 'queued', updated_at = now()
          where status = 'running' and updated_at < now() - make_interval(secs => ${Math.max(1, olderThanMs / 1000)})
          returning id, host_id as "hostId"`,
    );
    for (const h of new Set(r.map((x) => x.hostId))) if (h) await db.execute(sql`select pg_notify('pc_jobs', ${h})`);
    return r.length;
  },

  async listBackups(ctx, machineId) {
    await loadMachineDto(ctx, parse(idSchema, machineId));
    const r = await rows<{
      id: string;
      startedAt: Date;
      sizeBytes: number;
      offsite: boolean;
      status: string;
      finishedAt: Date | null;
      restorable: boolean;
    }>(
      ctx.db,
      sql`select id, started_at as "startedAt", size_bytes as "sizeBytes", offsite, status, finished_at as "finishedAt",
                 (location is not null and status in ('ok', 'verified')) as restorable
          from backups where machine_id = ${machineId} and org_id = ${orgOf(ctx)} order by started_at desc limit 50`,
    );
    return r.map((b) => ({
      id: b.id,
      startedAt: b.startedAt.toISOString(),
      sizeBytes: Number(b.sizeBytes),
      offsite: b.offsite,
      status: b.status,
      finishedAt: b.finishedAt?.toISOString() ?? null,
      restorable: b.restorable,
    }));
  },

  async backupNow(ctx, machineIds) {
    const u = requireAdmin(ctx);
    const orgId = orgOf(ctx);
    const ids = machineIds === undefined ? undefined : parse(z.array(idSchema).max(500), machineIds);
    return inTx(ctx, async (c) => {
      const ms = await rows<RawMachine>(
        c.db,
        ids
          ? sql`select ${rawCols} from machines where org_id = ${orgId} and id = any(${arr([...new Set(ids)])}::text[])`
          : sql`select ${rawCols} from machines where org_id = ${orgId} and kind <> 'physical' and status in ('running', 'stopped')`,
      );
      if (ids && ms.length !== new Set(ids).size) throw notFound('Machine');
      const eligible = ms.filter(
        (m) => m.kind !== 'physical' && m.hostId && m.status !== 'creating' && m.status !== 'deleting',
      );
      if (ids && eligible.length !== ms.length)
        throw new AppError('VALIDATION', 'Some machines cannot be backed up', { reason: 'not_eligible' });
      if (eligible.length === 0) return { jobIds: [] };
      const policies = await loadPolicies(c.db, orgId);
      // Spend cap (billing.onCap = stop_new_backups): new backups to the Private Compute cloud wait; local ones run.
      const capSplit = await splitBackupsForCap(c.db, orgId, policies, eligible, nowOf(c));
      if (capSplit.blocked.length > 0 && (ids || capSplit.allowed.length === 0)) {
        throw new AppError('POLICY', 'The monthly cloud spending cap is reached', {
          reason: 'spend_cap_reached',
          machines: capSplit.blocked.length,
        });
      }
      const skippedForCap = capSplit.blocked.length;
      eligible.splice(0, eligible.length, ...capSplit.allowed);
      const immutableUntil = new Date(Date.now() + policies.backup.immutableDays * 86_400_000);
      const backupIds = eligible.map(() => newId('bak'));
      await c.db.execute(
        sql`insert into backups (id, org_id, machine_id, offsite, immutable_until, status) values ${sql.join(
          eligible.map(
            (m, i) =>
              sql`(${backupIds[i]}, ${orgId}, ${m.id}, ${m.backupMode === 'cloud'}, ${immutableUntil}, 'running')`,
          ),
          sql`, `,
        )}`,
      );
      const batchId = newId('bat');
      const jobIds = await createJobs(
        c.db,
        eligible.map((m, i) => ({
          orgId,
          hostId: m.hostId,
          machineId: m.id,
          batchId,
          type: 'backup',
          payload: {
            machineId: m.id,
            externalRef: m.externalRef,
            backupId: backupIds[i],
            offsite: m.backupMode === 'cloud',
            immutableDays: policies.backup.immutableDays,
          },
          createdBy: u.userId,
        })),
      );
      await recordAudit(c, {
        action: 'backup.run',
        targetType: 'org',
        targetId: orgId,
        targetLabel: '',
        meta: {
          batchId,
          count: eligible.length,
          machineIds: eligible.slice(0, 50).map((m) => m.id),
          ...(skippedForCap ? { skippedForCap } : {}),
        },
      });
      return skippedForCap ? { jobIds, skippedForCap } : { jobIds };
    });
  },

  async backupStatus(ctx) {
    requireStaff(ctx);
    const orgId = orgOf(ctx);
    const [per, agg, policies] = await Promise.all([
      rows<{
        id: string;
        name: string;
        backupMode: string;
        lastAt: Date | null;
        sizeBytes: string | null;
        offsite: boolean | null;
        status: string | null;
        okCount: number;
      }>(
        ctx.db,
        sql`select m.id, m.name, m.backup_mode as "backupMode", coalesce(b.finished_at, b.started_at) as "lastAt", b.size_bytes::text as "sizeBytes",
                   b.offsite, b.status,
                   (select count(*)::int from backups x where x.machine_id = m.id and x.status in ('ok', 'verified')) as "okCount"
            from machines m
            left join lateral (select * from backups b where b.machine_id = m.id order by b.started_at desc limit 1) b on true
            where m.org_id = ${orgId} and m.kind <> 'physical' and m.status <> 'deleting'
            order by m.name`,
      ),
      one<{ lastRunAt: Date | null; verifiedAt: Date | null; offsiteBytes: string | null }>(
        ctx.db,
        sql`select (select max(finished_at) from backups where org_id = ${orgId} and status in ('ok', 'verified')) as "lastRunAt",
                   (select max(coalesce(finished_at, started_at)) from backups where org_id = ${orgId} and status = 'verified'
                      and started_at > now() - interval '30 days') as "verifiedAt",
                   (select coalesce(sum(s.size_bytes), 0)::text from (
                      select distinct on (machine_id) size_bytes from backups
                      where org_id = ${orgId} and offsite and status in ('ok', 'verified') order by machine_id, started_at desc) s) as "offsiteBytes"`,
      ),
      loadPolicies(ctx.db, orgId),
    ]);
    const missing = per.filter((m) => m.backupMode !== 'cloud').map((m) => ({ id: m.id, name: m.name }));
    const offsiteTarget = policies.backup.offsite === 'pc_cloud' || !!policies.backup.s3;
    return {
      rule32110: {
        copies: per.length > 0 && per.every((m) => m.okCount > 0),
        media: offsiteTarget,
        offsite: { ok: per.length > 0 && missing.length === 0, missing },
        immutable: policies.backup.offsite === 'pc_cloud' || policies.backup.s3?.objectLock === true,
        restoreTest: { ok: !!agg?.verifiedAt, at: agg?.verifiedAt?.toISOString() ?? null },
      },
      lastRunAt: agg?.lastRunAt?.toISOString() ?? null,
      offsiteGb: Math.round((Number(agg?.offsiteBytes ?? 0) / 1e9) * 10) / 10,
      perMachine: per.map((m) => ({
        id: m.id,
        name: m.name,
        lastAt: m.lastAt?.toISOString() ?? null,
        sizeBytes: Number(m.sizeBytes ?? 0),
        offsite: m.backupMode === 'cloud',
        status: m.status ?? 'none',
      })),
    };
  },

  async enableOffsite(ctx, machineIds) {
    requireAdmin(ctx);
    const orgId = orgOf(ctx);
    const ids = [...new Set(parse(z.array(idSchema).min(1).max(500), machineIds))];
    await inTx(ctx, async (c) => {
      const ms = await rows<{ id: string; name: string; kind: string; backupMode: string }>(
        c.db,
        sql`select id, name, kind, backup_mode as "backupMode" from machines where org_id = ${orgId} and id = any(${arr(ids)}::text[]) for update`,
      );
      if (ms.length !== ids.length) throw notFound('Machine');
      if (ms.some((m) => m.kind === 'physical'))
        throw new AppError('VALIDATION', 'Physical PCs are not backed up as a whole', { reason: 'physical' });
      await c.db.execute(
        sql`update machines set backup_mode = 'cloud' where org_id = ${orgId} and id = any(${arr(ids)}::text[])`,
      );
      const base = actorFields(c);
      await writeAudit(
        c.db,
        ms.map((m) => ({
          ...base,
          ip: c.ip ?? null,
          action: 'backup.offsite_enable',
          targetType: 'machine',
          targetId: m.id,
          targetLabel: m.name,
          meta: { from: m.backupMode },
        })),
      );
    });
  },
};

export type { Role };
