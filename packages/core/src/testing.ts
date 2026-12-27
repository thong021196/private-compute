/**
 * Test helpers (`@pc/core/testing`). Every test file gets its own database cloned from a migrated
 * template (`pc_template`), so workspaces can run tests in parallel without colliding.
 */
import { randomBytes } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { generate } from 'otplib';
import pg from 'pg';
import type { AgentScopes, Ctx, Role } from './contracts';
import { createDb, type Db } from './db';
import { newId } from './ids';
import { randomToken, sha256 } from './lib/crypto';
import { one, rows } from './lib/sql';
import { migrationsHash, runMigrations } from './migrations';
import { hosts } from './services/hosts';
import { orgs } from './services/orgs';

const BASE_URL = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL ?? 'postgres://pc@127.0.0.1:54329/pc';
export const TEMPLATE_DB = 'pc_template';
const LOCK_KEY = 727274002;

function urlFor(dbName: string): string {
  const u = new URL(BASE_URL);
  u.pathname = `/${dbName}`;
  return u.toString();
}

async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const c = new pg.Client({ connectionString: urlFor('postgres') });
  await c.connect();
  try {
    return await fn(c);
  } finally {
    await c.end();
  }
}

let templateReady: Promise<void> | null = null;

/** Builds (or rebuilds when migrations changed) the template DB. Serialised across processes. */
function ensureTemplate(): Promise<void> {
  if (!templateReady) {
    templateReady = admin(async (c) => {
      const hash = migrationsHash();
      const check = async () =>
        (
          await c.query<{ d: string | null }>(
            `select shobj_description(oid, 'pg_database') as d from pg_database where datname = $1`,
            [TEMPLATE_DB],
          )
        ).rows[0];
      const cur = await check();
      if (cur?.d === hash) return;
      await c.query('select pg_advisory_lock($1)', [LOCK_KEY]);
      try {
        const again = await check();
        if (again?.d === hash) return;
        if (again) await c.query(`drop database if exists ${TEMPLATE_DB} with (force)`);
        await c.query(`create database ${TEMPLATE_DB}`);
        const db = createDb(urlFor(TEMPLATE_DB), 2);
        try {
          await runMigrations(db);
        } finally {
          await db.$client.end();
        }
        await c.query(`comment on database ${TEMPLATE_DB} is '${hash}'`);
      } finally {
        await c.query('select pg_advisory_unlock($1)', [LOCK_KEY]);
      }
    }).catch((e) => {
      templateReady = null;
      throw e;
    });
  }
  return templateReady;
}

export interface TestDb {
  db: Db;
  url: string;
  drop(): Promise<void>;
}

let orphansSwept = false;

/** Drops test databases left behind by processes that no longer exist (crashed / killed test runs). */
async function sweepOrphans(c: pg.Client): Promise<void> {
  if (orphansSwept) return;
  orphansSwept = true;
  const dbs = await c.query<{ datname: string }>(`select datname from pg_database where datname like 'pc_test_%'`);
  for (const { datname } of dbs.rows) {
    const pid = Number(/^pc_test_(\d+)_/.exec(datname)?.[1]);
    if (!pid || pid === process.pid) continue;
    let alive = true;
    try {
      process.kill(pid, 0);
    } catch (e) {
      alive = (e as { code?: string }).code !== 'ESRCH';
    }
    if (!alive) await c.query(`drop database if exists ${datname} with (force)`).catch(() => {});
  }
}

/** Fresh database cloned from the migrated template. Call drop() in afterAll. */
export async function createTestDb(): Promise<TestDb> {
  await ensureTemplate();
  const name = `pc_test_${process.pid}_${randomBytes(4).toString('hex')}`;
  await admin(async (c) => {
    await sweepOrphans(c);
    for (let attempt = 0; ; attempt++) {
      try {
        await c.query(`create database ${name} template ${TEMPLATE_DB}`);
        return;
      } catch (e) {
        const code = (e as { code?: string }).code;
        // 55006: template busy (another process connected); 3D000: template being rebuilt by another process.
        if ((code === '55006' || code === '3D000') && attempt < 50) {
          await new Promise((r) => setTimeout(r, 100 + Math.random() * 200));
          if (code === '3D000') {
            templateReady = null;
            await ensureTemplate();
          }
          continue;
        }
        throw e;
      }
    }
  });
  const url = urlFor(name);
  const db = createDb(url, 6);
  let dropped = false;
  return {
    db,
    url,
    async drop() {
      if (dropped) return;
      dropped = true;
      await db.$client.end().catch(() => {});
      await admin((c) => c.query(`drop database if exists ${name} with (force)`)).catch(() => {});
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Contexts
// ---------------------------------------------------------------------------------------------
export async function userCtx(db: Db, orgId: string, userId: string, extra?: Partial<Ctx>): Promise<Ctx> {
  const r = await one<{ role: Role; name: string }>(
    db,
    sql`select m.role, u.name from memberships m join users u on u.id = m.user_id where m.org_id = ${orgId} and m.user_id = ${userId}`,
  );
  if (!r) throw new Error(`userCtx: ${userId} is not a member of ${orgId}`);
  return { db, actor: { type: 'user', userId, orgId, role: r.role, label: r.name }, ip: '127.0.0.1', ...extra };
}

export function systemCtx(db: Db): Ctx {
  return { db, actor: { type: 'system', label: 'system' } };
}

export function operatorCtx(db: Db, userId: string, label = 'Operator'): Ctx {
  return { db, actor: { type: 'operator', userId, label } };
}

export async function agentCtx(db: Db, agentId: string, extra?: Partial<Ctx>): Promise<Ctx> {
  const r = await one<{ orgId: string; name: string }>(
    db,
    sql`select org_id as "orgId", name from ai_agents where id = ${agentId}`,
  );
  if (!r) throw new Error(`agentCtx: unknown agent ${agentId}`);
  return { db, actor: { type: 'agent', agentId, orgId: r.orgId, label: r.name }, ...extra };
}

// ---------------------------------------------------------------------------------------------
// Seeding
// ---------------------------------------------------------------------------------------------
export interface SeededUser {
  userId: string;
  email: string;
  name: string;
  role: Role;
}

export interface SeedOrgOptions {
  name?: string;
  slug?: string;
  locale?: 'en' | 'vi';
  /** Extra plain members beyond owner/admin/support/member (default 0). */
  extraMembers?: number;
  /** Hosts to create (default one online 64 GB / 2 TB host). */
  hosts?: {
    name?: string;
    ramMb?: number;
    diskGb?: number;
    diskUsedGb?: number;
    status?: 'online' | 'offline' | 'registering';
    platform?: 'mock' | 'hyperv' | 'proxmox' | 'incus' | 'pc';
    agentVersion?: string;
  }[];
  /** Creates running machines: one employee machine for owner/member, one shared machine, one agent machine. */
  machines?: boolean;
  /** Creates an agent owned by `member` on the agent machine (requires machines). */
  agents?: boolean;
  agentScopes?: Partial<AgentScopes>;
}

export interface SeededOrg {
  orgId: string;
  slug: string;
  name: string;
  owner: SeededUser;
  admin: SeededUser;
  support: SeededUser;
  member: SeededUser;
  member2: SeededUser;
  users: SeededUser[];
  hostIds: string[];
  hostTokens: string[];
  templateIds: string[];
  machineIds: { owner?: string; member?: string; shared?: string; agent?: string };
  agentId?: string;
  agentToken?: string;
  ctx: { owner: Ctx; admin: Ctx; support: Ctx; member: Ctx; member2: Ctx };
}

const rnd = () => randomBytes(3).toString('hex');

export async function createUser(
  db: Db,
  input: { name: string; email?: string; locale?: 'en' | 'vi'; isOperator?: boolean },
): Promise<SeededUser & { role: 'member' }> {
  const id = newId('usr');
  const email = (
    input.email ?? `${input.name.toLowerCase().replace(/[^a-z0-9]+/g, '.')}.${rnd()}@example.test`
  ).toLowerCase();
  await db.execute(
    sql`insert into users (id, email, name, locale, is_operator) values (${id}, ${email}, ${input.name}, ${input.locale ?? 'vi'}, ${input.isOperator ?? false})`,
  );
  return { userId: id, email, name: input.name, role: 'member' };
}

export async function addMember(
  db: Db,
  orgId: string,
  userId: string,
  role: Role,
  status: 'active' | 'invited' | 'suspended' = 'active',
): Promise<void> {
  await db.execute(
    sql`insert into memberships (org_id, user_id, role, status) values (${orgId}, ${userId}, ${role}::role, ${status}::member_status)
        on conflict (org_id, user_id) do update set role = excluded.role, status = excluded.status`,
  );
}

/** Every test server has these; four Windows ones and an Ubuntu one, in this order in `templateIds`. */
const TEST_TEMPLATES = ['Kế toán', 'Kho', 'Sales', 'Văn phòng', 'Ubuntu'].map((name) => ({
  ref: `ref-${name}`,
  name,
  os: name === 'Ubuntu' ? 'Ubuntu' : 'Windows 11',
  apps: '',
}));

export async function createHost(
  db: Db,
  orgId: string,
  h: {
    name?: string;
    ramMb?: number;
    diskGb?: number;
    diskUsedGb?: number;
    status?: 'online' | 'offline' | 'registering';
    platform?: 'mock' | 'hyperv' | 'proxmox' | 'incus' | 'pc';
    cpuCores?: number;
    agentVersion?: string;
  } = {},
): Promise<{ hostId: string; token: string }> {
  const hostId = newId('hst');
  const token = `pch_${randomToken(32)}`;
  await db.execute(
    sql`insert into hosts (id, org_id, name, kind, platform, status, os, cpu_cores, ram_mb, disk_gb, disk_used_gb, agent_version, token_hash, last_seen_at)
        values (${hostId}, ${orgId}, ${h.name ?? `Host ${rnd()}`}, ${h.platform === 'pc' ? 'pc' : 'server'}, ${h.platform ?? 'mock'}::platform, ${h.status ?? 'online'}::host_status, 'Mock OS',
                ${h.cpuCores ?? 16}, ${h.ramMb ?? 65536}, ${h.diskGb ?? 2000}, ${h.diskUsedGb ?? 100}, ${h.agentVersion ?? '2.4.1'}, ${sha256(token)}, now())`,
  );
  if (h.platform !== 'pc') await hosts.syncTemplates(db, hostId, TEST_TEMPLATES);
  return { hostId, token };
}

export async function createMachine(
  db: Db,
  orgId: string,
  m: {
    name: string;
    kind: 'employee' | 'shared' | 'agent' | 'physical';
    hostId?: string | null;
    ownerUserId?: string | null;
    status?: string;
    ramMb?: number;
    diskGb?: number;
    vcpu?: number;
    templateId?: string | null;
    backupMode?: string;
    os?: string;
  },
): Promise<string> {
  const id = newId('mch');
  // An office PC always comes with its own agent (kind 'pc'), like after running the installer.
  const hostId =
    m.kind === 'physical' ? (await createHost(db, orgId, { name: m.name, platform: 'pc' })).hostId : (m.hostId ?? null);
  await db.execute(
    sql`insert into machines (id, org_id, name, kind, host_id, template_id, owner_user_id, os, vcpu, ram_mb, disk_gb, status, backup_mode, external_ref)
        values (${id}, ${orgId}, ${m.name}, ${m.kind}::machine_kind, ${hostId}, ${m.templateId ?? null},
                ${m.ownerUserId ?? null}, ${m.os ?? 'Windows 11 Pro'}, ${m.vcpu ?? 2}, ${m.ramMb ?? 4096}, ${m.diskGb ?? 80},
                ${m.status ?? 'running'}::machine_status, ${m.backupMode ?? (m.kind === 'physical' ? 'na' : 'local')}::backup_mode,
                ${m.kind === 'physical' ? 'this-pc' : `vm-${rnd()}`})`,
  );
  return id;
}

export async function createAgentRow(
  db: Db,
  orgId: string,
  a: {
    name: string;
    ownerUserId: string;
    machineId?: string | null;
    status?: string;
    scopes?: Partial<AgentScopes>;
    tool?: string;
    onEmployeeMachine?: boolean;
    task?: string;
  },
): Promise<{ agentId: string; token: string }> {
  const agentId = newId('agt');
  const token = `pc_live_${randomToken(32)}`;
  const scopes = {
    folders: [],
    web: [],
    hours: 'always',
    screen: true,
    shell: false,
    ...(a.scopes ?? {}),
  };
  await db.execute(
    sql`insert into ai_agents (id, org_id, name, slug, tool, owner_user_id, machine_id, on_employee_machine, status, task, token_hash, scopes)
        values (${agentId}, ${orgId}, ${a.name}, ${`${a.name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${rnd()}`}, ${a.tool ?? 'Claude'}, ${a.ownerUserId},
                ${a.machineId ?? null}, ${a.onEmployeeMachine ?? false}, ${a.status ?? 'active'}::agent_status, ${a.task ?? ''}, ${sha256(token)},
                ${JSON.stringify(scopes)}::jsonb)`,
  );
  if (a.machineId)
    await db.execute(sql`update machines set agent_id = ${agentId} where id = ${a.machineId} and kind = 'agent'`);
  return { agentId, token };
}

/** Creates an org with owner/admin/support/member/member2, hosts and optionally machines + an agent. */
export async function seedOrg(db: Db, opts: SeedOrgOptions = {}): Promise<SeededOrg> {
  const tag = rnd();
  const ownerU = await createUser(db, { name: 'Owner Minh', locale: opts.locale });
  const org = await orgs.createOrg(db, {
    ownerUserId: ownerU.userId,
    name: opts.name ?? `Test Org ${tag}`,
    slug: opts.slug ?? `test-${tag}`,
    locale: opts.locale ?? 'vi',
  });
  const mk = async (name: string, role: Role): Promise<SeededUser> => {
    const u = await createUser(db, { name, locale: opts.locale });
    await addMember(db, org.id, u.userId, role);
    return { ...u, role };
  };
  const owner: SeededUser = { ...ownerU, role: 'owner' };
  const admin = await mk('Admin Hoàng', 'admin');
  const support = await mk('Support Khoa', 'support');
  const member = await mk('Trần Lan', 'member');
  const member2 = await mk('Phạm Thu', 'member');
  const users = [owner, admin, support, member, member2];
  for (let i = 0; i < (opts.extraMembers ?? 0); i++) users.push(await mk(`Member ${i}`, 'member'));

  const hostIds: string[] = [];
  const hostTokens: string[] = [];
  for (const h of opts.hosts ?? [{}]) {
    const r = await createHost(db, org.id, h);
    hostIds.push(r.hostId);
    hostTokens.push(r.token);
  }
  const templateIds = (
    await rows<{ id: string }>(db, sql`select id from templates where org_id = ${org.id} order by os desc, name`)
  ).map((t) => t.id);

  const machineIds: SeededOrg['machineIds'] = {};
  let agentId: string | undefined;
  let agentToken: string | undefined;
  if (opts.machines && hostIds[0]) {
    const hostId = hostIds[0];
    machineIds.owner = await createMachine(db, org.id, {
      name: 'Máy của Minh',
      kind: 'employee',
      hostId,
      ownerUserId: owner.userId,
      templateId: templateIds[0],
    });
    machineIds.member = await createMachine(db, org.id, {
      name: 'Máy của Lan',
      kind: 'employee',
      hostId,
      ownerUserId: member.userId,
      os: 'Ubuntu',
      templateId: templateIds[0],
    });
    machineIds.shared = await createMachine(db, org.id, {
      name: 'Máy quầy bán hàng',
      kind: 'shared',
      hostId,
      templateId: templateIds[2],
    });
    await db.execute(
      sql`insert into machine_access (machine_id, user_id) values (${machineIds.shared}, ${member2.userId})`,
    );
    machineIds.agent = await createMachine(db, org.id, {
      name: 'AI-KeToan-01',
      kind: 'agent',
      hostId,
      templateId: templateIds[3],
    });
    if (opts.agents) {
      const a = await createAgentRow(db, org.id, {
        name: 'Trợ lý Kế toán',
        ownerUserId: member.userId,
        machineId: machineIds.agent,
        scopes: opts.agentScopes ?? {
          folders: [
            { path: 'D:\\KeToan\\2025', mode: 'write' },
            { path: 'D:\\KeToan\\MauBieu', mode: 'read' },
          ],
          web: ['hoadondientu.gdt.gov.vn', '*.minhan.vn'],
        },
      });
      agentId = a.agentId;
      agentToken = a.token;
    }
  }

  return {
    orgId: org.id,
    slug: org.slug,
    name: org.name,
    owner,
    admin,
    support,
    member,
    member2,
    users,
    hostIds,
    hostTokens,
    templateIds,
    machineIds,
    agentId,
    agentToken,
    ctx: {
      owner: await userCtx(db, org.id, owner.userId),
      admin: await userCtx(db, org.id, admin.userId),
      support: await userCtx(db, org.id, support.userId),
      member: await userCtx(db, org.id, member.userId),
      member2: await userCtx(db, org.id, member2.userId),
    },
  };
}

/** Inserts a ready session (MFA passed by default) and returns its cookie token. */
export async function createSession(
  db: Db,
  userId: string,
  opts: { orgId?: string | null; mfaPassed?: boolean; hours?: number } = {},
): Promise<string> {
  const token = randomToken(32);
  await db.execute(
    sql`insert into sessions (id, user_id, org_id, mfa_passed, expires_at)
        values (${sha256(token)}, ${userId}, ${opts.orgId ?? null}, ${opts.mfaPassed ?? true}, ${new Date(Date.now() + (opts.hours ?? 12) * 3_600_000)})`,
  );
  return token;
}

/** Newest outbox message for an address (tests read email codes / invite tokens from here). */
export async function latestOutbox(
  db: Db,
  to: string,
  kind?: string,
): Promise<{ subject: string; body: string; meta: Record<string, unknown> } | undefined> {
  return one(
    db,
    kind
      ? sql`select subject, body, meta from outbox where "to" = ${to.toLowerCase()} and meta->>'kind' = ${kind} order by created_at desc, id desc limit 1`
      : sql`select subject, body, meta from outbox where "to" = ${to.toLowerCase()} order by created_at desc, id desc limit 1`,
  );
}

export async function latestEmailCode(db: Db, email: string): Promise<string> {
  const m = await latestOutbox(db, email, 'email_code');
  const code = (m?.meta?.code as string | undefined) ?? /\b(\d{6})\b/.exec(m?.body ?? '')?.[1];
  if (!code) throw new Error(`no email code for ${email}`);
  return code;
}

/** TOTP code for `secret`, optionally `stepOffset` periods away from now (±1 is within tolerance). */
export function totpCode(secret: string, stepOffset = 0): Promise<string> {
  return generate({ secret, epoch: Math.floor(Date.now() / 1000) + stepOffset * 30 });
}

export async function auditRows(db: Db, orgId: string, action?: string) {
  return rows<{
    action: string;
    result: string;
    actorType: string;
    actorId: string | null;
    targetId: string | null;
    meta: Record<string, unknown>;
  }>(
    db,
    action
      ? sql`select action, result, actor_type as "actorType", actor_id as "actorId", target_id as "targetId", meta from audit_events where org_id = ${orgId} and action = ${action} order by id`
      : sql`select action, result, actor_type as "actorType", actor_id as "actorId", target_id as "targetId", meta from audit_events where org_id = ${orgId} order by id`,
  );
}

export { type FakeOidc, type IdTokenTamper, startFakeOidc } from './testing-oidc';
