/**
 * Demo data: "Công ty Minh An" (SPEC design mockups) + one platform operator.
 *
 *   npm run seed:demo -w @pc/core            # idempotent: creates the demo org if missing, prints credentials
 *   npm run seed:demo -w @pc/core -- --reset # deletes and recreates the demo org
 *
 * All demo users share one known TOTP secret (DEMO_TOTP_SECRET) so tests / e2e can sign in.
 * Email codes are read from the `outbox` table (non-production writes the code into meta.code).
 */
import { pathToFileURL } from 'node:url';
import { sql } from 'drizzle-orm';
import { createDb, type Db } from './db';
import { newId } from './ids';
import { randomToken, sha256 } from './lib/crypto';
import { defaultPolicies } from './lib/policies';
import { encryptSecret, SECRET_CONTEXT } from './lib/secret-box';
import { one, rows } from './lib/sql';
import { dbTx } from './lib/tx';
import { runMigrations } from './migrations';
import { type AuditEntry, writeAudit } from './services/audit';
import { starterTemplates } from './services/orgs';

export const DEMO_ORG_SLUG = 'minh-an';
export const DEMO_TOTP_SECRET = 'PCDEMOMINHANTOTPSECRETKEYABCDEFG';
export const DEMO_OPERATOR_EMAIL = 'ops@privatecompute.example';

export interface DemoSeedResult {
  orgId: string;
  created: boolean;
  users: Record<string, { userId: string; email: string; name: string; role: string }>;
  hostTokens: Record<string, string>;
  agentTokens: Record<string, string>;
  operator: { userId: string; email: string };
  totpSecret: string;
}

const PEOPLE = [
  {
    key: 'minh',
    name: 'Nguyễn Minh',
    email: 'minh@minhan.vn',
    role: 'owner',
    status: 'active',
    joined: -47,
    seen: [0, '07:55'],
  },
  {
    key: 'lan',
    name: 'Trần Lan',
    email: 'lan@minhan.vn',
    role: 'member',
    status: 'active',
    joined: -46,
    seen: [0, '08:12'],
  },
  {
    key: 'hoang',
    name: 'Lê Hoàng',
    email: 'hoang@minhan.vn',
    role: 'admin',
    status: 'active',
    joined: -46,
    seen: [0, '08:40'],
  },
  {
    key: 'thu',
    name: 'Phạm Thu',
    email: 'thu@minhan.vn',
    role: 'member',
    status: 'active',
    joined: -45,
    seen: [0, '10:05'],
  },
  {
    key: 'nam',
    name: 'Vũ Nam',
    email: 'nam@minhan.vn',
    role: 'member',
    status: 'active',
    joined: -45,
    seen: [-1, '17:30'],
  },
  {
    key: 'ha',
    name: 'Đỗ Hà',
    email: 'ha@minhan.vn',
    role: 'member',
    status: 'active',
    joined: -44,
    seen: [0, '09:02'],
  },
  {
    key: 'khoa',
    name: 'Bùi Khoa',
    email: 'khoa@minhan.vn',
    role: 'support',
    status: 'active',
    joined: -44,
    seen: [-2, '16:10'],
  },
  { key: 'mai', name: 'Hoàng Mai', email: 'mai@minhan.vn', role: 'member', status: 'invited', joined: -3, seen: null },
] as const;

type Key = (typeof PEOPLE)[number]['key'];

/** Date at Vietnam local time (UTC+7) `dayOffset` days from today. */
function vn(dayOffset: number, hhmm: string, now = new Date()): Date {
  const [h, m] = hhmm.split(':').map(Number) as [number, number];
  const local = new Date(now.getTime() + 7 * 3_600_000);
  const d = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate() + dayOffset, h - 7, m);
  return new Date(d);
}

async function deleteDemo(db: Db): Promise<void> {
  const org = await one<{ id: string }>(db, sql`select id from orgs where slug = ${DEMO_ORG_SLUG}`);
  if (org) await db.execute(sql`delete from orgs where id = ${org.id}`);
  const emails = PEOPLE.map((p) => p.email);
  for (const e of emails)
    await db.execute(
      sql`delete from users where email = ${e} and not exists (select 1 from ai_agents a where a.owner_user_id = users.id)`,
    );
}

export async function seedDemo(db: Db, opts: { reset?: boolean } = {}): Promise<DemoSeedResult> {
  if (opts.reset) await deleteDemo(db);
  const existing = await one<{ id: string }>(
    db,
    sql`select id from orgs where slug = ${DEMO_ORG_SLUG} and deleted_at is null`,
  );
  if (existing) return describeExisting(db, existing.id);

  return dbTx(db, async (tx) => {
    const orgId = newId('org');
    const now = new Date();
    const users: DemoSeedResult['users'] = {};
    const uid: Record<Key, string> = {} as Record<Key, string>;

    // ---- users (+ known TOTP) ----
    for (const p of PEOPLE) {
      const found = await one<{ id: string }>(tx, sql`select id from users where email = ${p.email}`);
      const id = found?.id ?? newId('usr');
      if (!found) {
        await tx.execute(
          sql`insert into users (id, email, name, locale, created_at) values (${id}, ${p.email}, ${p.name}, 'vi', ${vn(p.joined, '09:00', now)})`,
        );
      }
      uid[p.key] = id;
      users[p.key] = { userId: id, email: p.email, name: p.name, role: p.role };
      if (p.status === 'active') {
        await tx.execute(
          sql`insert into totp_secrets (user_id, secret, confirmed_at) values (${id}, ${encryptSecret(DEMO_TOTP_SECRET, SECRET_CONTEXT.totp(id))}, ${vn(p.joined, '09:20', now)})
              on conflict (user_id) do update set secret = excluded.secret, confirmed_at = excluded.confirmed_at, last_step = 0`,
        );
      }
    }
    const opFound = await one<{ id: string }>(tx, sql`select id from users where email = ${DEMO_OPERATOR_EMAIL}`);
    const operatorId = opFound?.id ?? newId('usr');
    if (!opFound) {
      await tx.execute(
        sql`insert into users (id, email, name, locale, is_operator) values (${operatorId}, ${DEMO_OPERATOR_EMAIL}, 'Platform Ops', 'en', true)`,
      );
    } else {
      await tx.execute(sql`update users set is_operator = true where id = ${operatorId}`);
    }
    await tx.execute(
      sql`insert into totp_secrets (user_id, secret, confirmed_at) values (${operatorId}, ${encryptSecret(DEMO_TOTP_SECRET, SECRET_CONTEXT.totp(operatorId))}, now())
          on conflict (user_id) do update set secret = excluded.secret, confirmed_at = excluded.confirmed_at, last_step = 0`,
    );

    // ---- org, memberships, templates, groups ----
    await tx.execute(
      sql`insert into orgs (id, name, slug, plan, locale, timezone, settings, created_at)
          values (${orgId}, 'Công ty Minh An', ${DEMO_ORG_SLUG}, 'standard', 'vi', 'Asia/Ho_Chi_Minh', ${JSON.stringify(defaultPolicies(orgId))}::jsonb, ${vn(-47, '08:30', now)})`,
    );
    for (const p of PEOPLE) {
      const seen = p.seen ? vn(p.seen[0], p.seen[1], now) : null;
      await tx.execute(
        sql`insert into memberships (org_id, user_id, role, status, created_at, last_seen_at)
            values (${orgId}, ${uid[p.key]}, ${p.role}::role, ${p.status}::member_status, ${vn(p.joined, '09:00', now)}, ${seen})`,
      );
    }
    const tplRefs = ['tpl-office-w11', 'tpl-accounting-w11', 'tpl-sales-w11', 'tpl-agent-w11', 'tpl-agent-ubuntu2404'];
    const tpl: string[] = [];
    for (const [i, t] of starterTemplates('vi').entries()) {
      const id = newId('tpl');
      tpl.push(id);
      await tx.execute(
        sql`insert into templates (id, org_id, name, os, apps, for_agents, source_ref, created_at)
            values (${id}, ${orgId}, ${t.name}, ${t.os}, ${t.apps}, ${t.forAgents}, ${tplRefs[i] ?? ''}, ${vn(-47, `08:3${i}`, now)})`,
      );
    }
    const [tOffice, tAcc, tSales, tAgentWin, tAgentLinux] = tpl as [string, string, string, string, string];
    const groups: [string, string, Key[]][] = [
      ['Kế toán', tAcc, ['lan', 'khoa']],
      ['Bán hàng', tSales, ['thu', 'nam', 'ha']],
      ['Kỹ thuật', tOffice, ['hoang', 'khoa']],
      ['Ban giám đốc', tOffice, ['minh']],
    ];
    for (const [name, templateId, people] of groups) {
      const gid = newId('grp');
      await tx.execute(
        sql`insert into groups (id, org_id, name, template_id, auto_provision) values (${gid}, ${orgId}, ${name}, ${templateId}, true)`,
      );
      for (const k of people)
        await tx.execute(sql`insert into group_members (group_id, user_id) values (${gid}, ${uid[k]})`);
    }

    // ---- hosts ----
    const hostTokens: Record<string, string> = {};
    const hHN = newId('hst');
    const hKT = newId('hst');
    const hosts = [
      {
        id: hHN,
        key: 'hanoi',
        name: 'Máy chủ văn phòng Hà Nội',
        location: 'Văn phòng Cầu Giấy, tầng 3',
        os: 'Windows Server 2022 · Hyper-V',
        cores: 16,
        ram: 65536,
        disk: 2000,
        used: 1640,
        cpu: 46,
        ip: '192.168.1.20',
        since: -47,
      },
      {
        id: hKT,
        key: 'ketoan',
        name: 'Máy bàn phòng kế toán',
        location: 'Phòng kế toán, tầng 2',
        os: 'Ubuntu 24.04 · Proxmox VE 8',
        cores: 12,
        ram: 32768,
        disk: 1000,
        used: 410,
        cpu: 22,
        ip: '192.168.1.31',
        since: -44,
      },
    ];
    for (const h of hosts) {
      const token = `pch_${randomToken(32)}`;
      hostTokens[h.key] = token;
      await tx.execute(
        sql`insert into hosts (id, org_id, name, location, platform, status, os, cpu_cores, ram_mb, disk_gb, disk_used_gb, cpu_pct, agent_version, ip, token_hash, last_seen_at, created_at)
            values (${h.id}, ${orgId}, ${h.name}, ${h.location}, 'mock', 'online', ${h.os}, ${h.cores}, ${h.ram}, ${h.disk}, ${h.used}, ${h.cpu}, '2.4.1',
                    ${h.ip}, ${sha256(token)}, now(), ${vn(h.since, '10:00', now)})`,
      );
    }

    // ---- machines (13: 9 on Hà Nội, 3 on kế toán, 1 physical) ----
    type M = {
      key: string;
      name: string;
      kind: 'employee' | 'shared' | 'agent' | 'physical';
      host: string | null;
      owner: Key | null;
      tpl: string | null;
      vcpu: number;
      ram: number;
      disk: number;
      status: 'running' | 'stopped';
      backup: 'cloud' | 'local' | 'na';
      os: string;
      created: number;
      access?: Key[];
    };
    const W = 'Windows 11 Pro';
    const ms: M[] = [
      {
        key: 'minh',
        name: 'Máy của Minh',
        kind: 'employee',
        host: hHN,
        owner: 'minh',
        tpl: tOffice,
        vcpu: 4,
        ram: 8192,
        disk: 120,
        status: 'stopped',
        backup: 'cloud',
        os: W,
        created: -47,
      },
      {
        key: 'lan',
        name: 'Máy của Lan',
        kind: 'employee',
        host: hHN,
        owner: 'lan',
        tpl: tAcc,
        vcpu: 4,
        ram: 12288,
        disk: 120,
        status: 'running',
        backup: 'cloud',
        os: W,
        created: -47,
      },
      {
        key: 'hoang',
        name: 'Máy của Hoàng',
        kind: 'employee',
        host: hHN,
        owner: 'hoang',
        tpl: tOffice,
        vcpu: 4,
        ram: 8192,
        disk: 120,
        status: 'running',
        backup: 'cloud',
        os: W,
        created: -46,
      },
      {
        key: 'thu',
        name: 'Máy của Thu',
        kind: 'employee',
        host: hHN,
        owner: 'thu',
        tpl: tOffice,
        vcpu: 2,
        ram: 4096,
        disk: 80,
        status: 'stopped',
        backup: 'cloud',
        os: W,
        created: -45,
      },
      {
        key: 'nam',
        name: 'Máy của Nam',
        kind: 'employee',
        host: hHN,
        owner: 'nam',
        tpl: tOffice,
        vcpu: 2,
        ram: 4096,
        disk: 80,
        status: 'running',
        backup: 'cloud',
        os: W,
        created: -45,
      },
      {
        key: 'ha',
        name: 'Máy của Hà',
        kind: 'employee',
        host: hHN,
        owner: 'ha',
        tpl: tOffice,
        vcpu: 2,
        ram: 4096,
        disk: 80,
        status: 'running',
        backup: 'cloud',
        os: W,
        created: -44,
      },
      {
        key: 'quay',
        name: 'Máy quầy bán hàng',
        kind: 'shared',
        host: hHN,
        owner: null,
        tpl: tSales,
        vcpu: 2,
        ram: 4096,
        disk: 80,
        status: 'running',
        backup: 'cloud',
        os: W,
        created: -44,
        access: ['thu', 'nam', 'ha'],
      },
      {
        key: 'donhang',
        name: 'AI-DonHang-01',
        kind: 'agent',
        host: hHN,
        owner: null,
        tpl: tAgentWin,
        vcpu: 2,
        ram: 4096,
        disk: 80,
        status: 'running',
        backup: 'cloud',
        os: W,
        created: -30,
      },
      {
        key: 'bot',
        name: 'Bot báo cáo',
        kind: 'agent',
        host: hHN,
        owner: null,
        tpl: tAgentLinux,
        vcpu: 2,
        ram: 4096,
        disk: 80,
        status: 'stopped',
        backup: 'local',
        os: 'Ubuntu 24.04',
        created: -28,
      },
      {
        key: 'khoa',
        name: 'Máy của Khoa',
        kind: 'employee',
        host: hKT,
        owner: 'khoa',
        tpl: tOffice,
        vcpu: 4,
        ram: 8192,
        disk: 120,
        status: 'running',
        backup: 'local',
        os: W,
        created: -44,
      },
      {
        key: 'ktchung',
        name: 'Máy kế toán dùng chung',
        kind: 'shared',
        host: hKT,
        owner: null,
        tpl: tAcc,
        vcpu: 4,
        ram: 8192,
        disk: 120,
        status: 'running',
        backup: 'cloud',
        os: W,
        created: -44,
        access: ['lan', 'ha'],
      },
      {
        key: 'ketoan',
        name: 'AI-KeToan-01',
        kind: 'agent',
        host: hKT,
        owner: null,
        tpl: tAgentWin,
        vcpu: 2,
        ram: 4096,
        disk: 80,
        status: 'running',
        backup: 'cloud',
        os: W,
        created: -44,
      },
      {
        key: 'pcgd',
        name: 'PC phòng giám đốc',
        kind: 'physical',
        host: null,
        owner: 'minh',
        tpl: null,
        vcpu: 12,
        ram: 32768,
        disk: 0,
        status: 'running',
        backup: 'na',
        os: W,
        created: -20,
      },
    ];
    const mid: Record<string, string> = {};
    for (const m of ms) {
      const id = newId('mch');
      mid[m.key] = id;
      const meta = {};
      if (m.kind === 'physical') {
        m.host = newId('hst');
        await tx.execute(
          sql`insert into hosts (id, org_id, name, kind, platform, status, os, cpu_cores, ram_mb, disk_gb, disk_used_gb, cpu_pct, agent_version, ip, token_hash, last_seen_at, created_at)
              values (${m.host}, ${orgId}, 'MINHAN-GD-01', 'pc', 'pc', 'online', ${m.os}, ${m.vcpu}, ${m.ram}, 512, 210, 6, '2.4.1', '113.161.70.21',
                      ${sha256(m.host)}, now(), ${vn(m.created, '09:00', now)})`,
        );
      }
      await tx.execute(
        sql`insert into machines (id, org_id, name, kind, host_id, template_id, owner_user_id, os, vcpu, ram_mb, disk_gb, status, backup_mode, external_ref, location, meta, last_backup_at, created_at)
            values (${id}, ${orgId}, ${m.name}, ${m.kind}::machine_kind, ${m.host}, ${m.tpl}, ${m.owner ? uid[m.owner] : null}, ${m.os}, ${m.vcpu}, ${m.ram}, ${m.disk},
                    ${m.status}::machine_status, ${m.backup}::backup_mode, ${m.kind === 'physical' ? 'this-pc' : `vm-${m.key}`},
                    ${m.kind === 'physical' ? 'Phòng giám đốc, tầng 3' : null}, ${JSON.stringify(meta)}::jsonb,
                    ${m.kind === 'physical' ? null : vn(-1, '23:04', now)}, ${vn(m.created, '09:00', now)})`,
      );
      for (const k of m.access ?? [])
        await tx.execute(sql`insert into machine_access (machine_id, user_id) values (${id}, ${uid[k]})`);
    }

    // ---- AI agents ----
    const agentTokens: Record<string, string> = {};
    const ags = [
      {
        key: 'ketoan',
        name: 'Trợ lý Kế toán',
        slug: 'ai-ketoan-01',
        tool: 'Claude',
        owner: 'lan' as Key,
        machine: mid.ketoan,
        onEmp: false,
        status: 'active',
        task: 'Dọn file trùng trong D:\\KeToan\\2025',
        scopes: {
          folders: [
            { path: 'D:\\KeToan\\2025', mode: 'write' },
            { path: 'D:\\KeToan\\MauBieu', mode: 'read' },
          ],
          web: ['hoadondientu.gdt.gov.vn', '*.minhan.vn'],
          apps: ['File Explorer', 'Excel', 'MISA', 'Trình duyệt'],
          trashOnly: true,
          hours: 'always',
          emailExternal: false,
          shell: false,
        },
      },
      {
        key: 'donhang',
        name: 'Trợ lý Đơn hàng',
        slug: 'ai-donhang-01',
        tool: 'ChatGPT',
        owner: 'thu' as Key,
        machine: mid.donhang,
        onEmp: false,
        status: 'active',
        task: 'Gửi báo giá tháng 12 cho 3 khách',
        scopes: {
          folders: [{ path: 'D:\\DonHang', mode: 'write' }],
          web: ['*.minhan.vn'],
          apps: ['Excel', 'Trình duyệt'],
          trashOnly: true,
          hours: 'office',
          emailExternal: true,
          shell: false,
        },
      },
      {
        key: 'bot',
        name: 'Bot báo cáo',
        slug: 'bot-baocao',
        tool: 'Hermes',
        owner: 'hoang' as Key,
        machine: mid.bot,
        onEmp: false,
        status: 'resting',
        task: 'Báo cáo doanh thu 07:00 hằng ngày',
        scopes: {
          folders: [
            { path: '/srv/baocao', mode: 'write' },
            { path: '/srv/data', mode: 'read' },
          ],
          web: [],
          apps: [],
          trashOnly: true,
          hours: 'always',
          emailExternal: false,
          shell: true,
        },
      },
      {
        key: 'hoang',
        name: 'Trợ lý của Hoàng',
        slug: 'tro-ly-hoang',
        tool: 'Claude Code',
        owner: 'hoang' as Key,
        machine: mid.hoang,
        onEmp: true,
        status: 'active',
        task: 'Theo dõi máy chủ Hà Nội, viết script',
        scopes: {
          folders: [{ path: 'C:\\Users\\hoang\\scripts', mode: 'write' }],
          web: ['*.minhan.vn'],
          apps: ['PowerShell', 'VS Code'],
          trashOnly: true,
          hours: 'always',
          emailExternal: false,
          shell: true,
        },
      },
    ];
    const aid: Record<string, string> = {};
    for (const a of ags) {
      const id = newId('agt');
      aid[a.key] = id;
      const token = `pc_live_${randomToken(32)}`;
      agentTokens[a.slug] = token;
      await tx.execute(
        sql`insert into ai_agents (id, org_id, name, slug, tool, owner_user_id, machine_id, on_employee_machine, status, task, token_hash, scopes, created_at, token_created_at)
            values (${id}, ${orgId}, ${a.name}, ${a.slug}, ${a.tool}, ${uid[a.owner]}, ${a.machine ?? null}, ${a.onEmp}, ${a.status}::agent_status, ${a.task},
                    ${sha256(token)}, ${JSON.stringify(a.scopes)}::jsonb, ${vn(-44, '10:00', now)}, ${vn(-44, '10:00', now)})`,
      );
      if (!a.onEmp && a.machine) await tx.execute(sql`update machines set agent_id = ${id} where id = ${a.machine}`);
    }

    // ---- backups: last 3 nights + a verified restore test ----
    for (const m of ms) {
      if (m.kind === 'physical') continue;
      for (const [d, t, gb] of [
        [-3, '23:05', 5.1],
        [-2, '23:03', 3.9],
        [-1, '23:04', 4.2],
      ] as const) {
        const started = vn(d, t, now);
        await tx.execute(
          sql`insert into backups (id, org_id, machine_id, started_at, finished_at, size_bytes, offsite, immutable_until, status)
              values (${newId('bak')}, ${orgId}, ${mid[m.key]}, ${started}, ${new Date(started.getTime() + 9 * 60_000)}, ${Math.round(gb * 1e9 * (m.ram / 8192))},
                      ${m.backup === 'cloud'}, ${new Date(started.getTime() + 30 * 86_400_000)}, 'ok')`,
        );
      }
    }
    await tx.execute(
      sql`insert into backups (id, org_id, machine_id, started_at, finished_at, size_bytes, offsite, immutable_until, status)
          values (${newId('bak')}, ${orgId}, ${mid.lan}, ${vn(-5, '03:00', now)}, ${vn(-5, '03:20', now)}, 0, true, null, 'verified')`,
    );

    // ---- invite (Hoàng Mai, sent 3 days ago, expires in 4) ----
    await tx.execute(
      sql`insert into invites (id, org_id, email, role, group_id, provision_machine, token_hash, invited_by, expires_at, created_at)
          values (${newId('inv')}, ${orgId}, 'mai@minhan.vn', 'member', null, true, ${sha256(randomToken(32))}, ${uid.minh},
                  ${new Date(vn(-3, '10:00', now).getTime() + 7 * 86_400_000)}, ${vn(-3, '10:00', now)})`,
    );

    // ---- a finished view session (Lê Hoàng viewed Máy của Lan with consent) ----
    await tx.execute(
      sql`insert into view_requests (id, org_id, machine_id, requester_id, mode, reason, status, created_at, expires_at, decided_at)
          values (${newId('vrq')}, ${orgId}, ${mid.lan}, ${uid.hoang}, 'view', 'Hỗ trợ lỗi MISA', 'ended', ${vn(0, '10:11', now)}, ${vn(0, '10:18', now)}, ${vn(0, '10:12', now)})`,
    );

    // ---- audit history ----
    const U = (k: Key) => ({ actorType: 'user' as const, actorId: uid[k], actorLabel: users[k]?.name ?? '' });
    const A = (k: string, label: string) => ({
      actorType: 'agent' as const,
      actorId: aid[k] ?? null,
      actorLabel: label,
    });
    const S = { actorType: 'system' as const, actorId: null, actorLabel: 'system' };
    const H = (id: string, label: string) => ({ actorType: 'host' as const, actorId: id, actorLabel: label });
    const ev: (Omit<AuditEntry, 'orgId'> & { at: Date })[] = [
      {
        ...U('minh'),
        at: vn(-47, '08:30', now),
        action: 'org.create',
        targetType: 'org',
        targetId: orgId,
        targetLabel: 'Công ty Minh An',
        ip: '113.190.12.4',
      },
      {
        ...U('minh'),
        at: vn(-47, '08:40', now),
        action: 'auth.login',
        targetType: 'user',
        targetId: uid.minh,
        targetLabel: 'Nguyễn Minh',
        meta: { method: 'totp' },
        ip: '113.190.12.4',
      },
      {
        ...H(hHN, 'Máy chủ văn phòng Hà Nội'),
        at: vn(-47, '10:00', now),
        action: 'host.register',
        targetType: 'host',
        targetId: hHN,
        targetLabel: 'Máy chủ văn phòng Hà Nội',
        meta: { platform: 'hyperv' },
      },
      ...PEOPLE.filter((p) => p.key !== 'minh' && p.key !== 'mai').map((p) => ({
        ...U('minh'),
        at: vn(-47, '11:00', now),
        action: 'member.invite',
        targetType: 'user',
        targetId: uid[p.key],
        targetLabel: p.email,
        meta: { role: p.role },
      })),
      ...ms
        .filter((m) => m.kind !== 'physical')
        .map((m) => ({
          ...U('minh'),
          at: vn(m.created, '09:00', now),
          action: 'machine.provision',
          targetType: 'machine',
          targetId: mid[m.key],
          targetLabel: m.name,
          meta: { kind: m.kind },
        })),
      ...PEOPLE.filter((p) => p.key !== 'minh' && p.key !== 'mai').map((p) => ({
        ...U(p.key),
        at: vn(p.joined, '09:20', now),
        action: 'member.join',
        targetType: 'user',
        targetId: uid[p.key],
        targetLabel: p.name,
      })),
      {
        ...H(hKT, 'Máy bàn phòng kế toán'),
        at: vn(-44, '10:00', now),
        action: 'host.register',
        targetType: 'host',
        targetId: hKT,
        targetLabel: 'Máy bàn phòng kế toán',
        meta: { platform: 'proxmox' },
      },
      ...ags.map((a) => ({
        ...U(a.owner === 'lan' || a.owner === 'thu' ? 'minh' : 'hoang'),
        at: vn(-44, '10:00', now),
        action: 'agent.create',
        targetType: 'agent',
        targetId: aid[a.key],
        targetLabel: a.name,
        meta: { tool: a.tool },
      })),
      {
        ...U('minh'),
        at: vn(-20, '14:00', now),
        action: 'machine.add_physical',
        targetType: 'machine',
        targetId: mid.pcgd,
        targetLabel: 'PC phòng giám đốc',
      },
      {
        ...U('minh'),
        at: vn(-15, '16:30', now),
        action: 'policy.update',
        targetType: 'org',
        targetId: orgId,
        targetLabel: 'Công ty Minh An',
        meta: { changed: ['session.watermark'] },
      },
      {
        ...U('minh'),
        at: vn(-3, '10:00', now),
        action: 'member.invite',
        targetType: 'user',
        targetId: uid.mai,
        targetLabel: 'mai@minhan.vn',
        meta: { role: 'member' },
      },
      {
        ...U('lan'),
        at: vn(-1, '17:45', now),
        action: 'desktop.open',
        targetType: 'machine',
        targetId: mid.lan,
        targetLabel: 'Máy của Lan',
        meta: { mode: 'use' },
        ip: '192.168.1.54',
      },
      {
        ...S,
        at: vn(-1, '23:04', now),
        action: 'backup.run',
        targetType: 'org',
        targetId: orgId,
        targetLabel: '',
        meta: { count: 12 },
      },
      {
        ...S,
        at: vn(0, '08:00', now),
        action: 'backup.completed',
        targetType: 'org',
        targetId: orgId,
        targetLabel: '',
        meta: { machines: 10, changedGb: 38 },
      },
      {
        ...U('lan'),
        at: vn(0, '08:12', now),
        action: 'auth.login',
        targetType: 'user',
        targetId: uid.lan,
        targetLabel: 'Trần Lan',
        meta: { method: 'passkey' },
        ip: '192.168.1.54',
      },
      {
        ...U('lan'),
        at: vn(0, '08:12', now),
        action: 'desktop.open',
        targetType: 'machine',
        targetId: mid.lan,
        targetLabel: 'Máy của Lan',
        meta: { mode: 'use' },
        ip: '192.168.1.54',
      },
      {
        ...U('hoang'),
        at: vn(0, '08:40', now),
        action: 'auth.login',
        targetType: 'user',
        targetId: uid.hoang,
        targetLabel: 'Lê Hoàng',
        meta: { method: 'totp' },
        ip: '14.232.80.17',
      },
      {
        ...U('minh'),
        at: vn(0, '09:30', now),
        action: 'machine.resize',
        targetType: 'machine',
        targetId: mid.lan,
        targetLabel: 'Máy của Lan',
        meta: { size: 'medium_plus', to: { ramMb: 12288 } },
      },
      {
        ...A('ketoan', 'Trợ lý Kế toán'),
        at: vn(0, '09:30', now),
        action: 'agent.action',
        targetType: 'tool',
        targetId: aid.ketoan,
        targetLabel: 'screenshot',
        meta: { tool: 'screenshot' },
      },
      {
        ...A('ketoan', 'Trợ lý Kế toán'),
        at: vn(0, '09:36', now),
        action: 'agent.action',
        targetType: 'file',
        targetId: aid.ketoan,
        targetLabel: 'D:\\KeToan\\2025',
        meta: { tool: 'list_files' },
      },
      {
        ...A('ketoan', 'Trợ lý Kế toán'),
        at: vn(0, '09:38', now),
        action: 'agent.action',
        targetType: 'url',
        targetId: aid.ketoan,
        targetLabel: 'https://tygia.example.vn',
        result: 'blocked',
        meta: { tool: 'open_url', reason: 'url_not_in_allowlist' },
      },
      {
        ...A('ketoan', 'Trợ lý Kế toán'),
        at: vn(0, '09:41', now),
        action: 'agent.action',
        targetType: 'file',
        targetId: aid.ketoan,
        targetLabel: 'D:\\KeToan\\2025\\HoaDon_T11 (1).xlsx',
        meta: { tool: 'move_to_trash' },
      },
      {
        ...A('donhang', 'Trợ lý Đơn hàng'),
        at: vn(0, '10:06', now),
        action: 'agent.action',
        targetType: 'tool',
        targetId: aid.donhang,
        targetLabel: 'send_email',
        meta: { tool: 'type_text', note: 'quotes_sent', count: 3 },
      },
      {
        ...U('hoang'),
        at: vn(0, '10:11', now),
        action: 'view.request',
        targetType: 'machine',
        targetId: mid.lan,
        targetLabel: 'Máy của Lan',
        meta: { mode: 'view', reason: 'Hỗ trợ lỗi MISA' },
      },
      {
        ...U('lan'),
        at: vn(0, '10:12', now),
        action: 'view.accept',
        targetType: 'machine',
        targetId: mid.lan,
        targetLabel: 'Máy của Lan',
        meta: { requester: 'Lê Hoàng', mode: 'view' },
      },
      {
        ...U('hoang'),
        at: vn(0, '10:12', now),
        action: 'desktop.open',
        targetType: 'machine',
        targetId: mid.lan,
        targetLabel: 'Máy của Lan',
        meta: { mode: 'view', consent: 'accepted' },
      },
      {
        ...U('lan'),
        at: vn(0, '10:18', now),
        action: 'view.end',
        targetType: 'machine',
        targetId: mid.lan,
        targetLabel: 'Máy của Lan',
      },
    ];
    await writeAudit(
      tx,
      ev.sort((a, b) => a.at.getTime() - b.at.getTime()).map((e) => ({ ...e, orgId })),
    );

    return {
      orgId,
      created: true,
      users,
      hostTokens,
      agentTokens,
      operator: { userId: operatorId, email: DEMO_OPERATOR_EMAIL },
      totpSecret: DEMO_TOTP_SECRET,
    };
  });
}

async function describeExisting(db: Db, orgId: string): Promise<DemoSeedResult> {
  const us = await rows<{ key: string; userId: string; email: string; name: string; role: string }>(
    db,
    sql`select split_part(u.email, '@', 1) as key, u.id as "userId", u.email, u.name, m.role from memberships m join users u on u.id = m.user_id where m.org_id = ${orgId}`,
  );
  const op = await one<{ id: string }>(db, sql`select id from users where email = ${DEMO_OPERATOR_EMAIL}`);
  return {
    orgId,
    created: false,
    users: Object.fromEntries(us.map((u) => [u.key, { userId: u.userId, email: u.email, name: u.name, role: u.role }])),
    hostTokens: {},
    agentTokens: {},
    operator: { userId: op?.id ?? '', email: DEMO_OPERATOR_EMAIL },
    totpSecret: DEMO_TOTP_SECRET,
  };
}

function printCredentials(r: DemoSeedResult): void {
  const lines = [
    '',
    `Demo organisation "Công ty Minh An" (${r.orgId}) ${r.created ? 'created' : 'already exists (use --reset to recreate)'}`,
    '',
    'Sign in: enter the email → read the 6-digit code from the outbox → enter a TOTP code.',
    `  TOTP secret (all demo users + operator): ${r.totpSecret}`,
    `  TOTP code now:   npx tsx -e "import('otplib').then(o=>o.generate({secret:'${r.totpSecret}'})).then(console.log)"`,
    `  Email code:      psql "$DATABASE_URL" -Atc "select meta->>'code' from outbox where \\"to\\"='minh@minhan.vn' order by created_at desc limit 1"`,
    '',
    'Users:',
    ...Object.values(r.users).map((u) => `  ${u.role.padEnd(8)} ${u.name.padEnd(14)} ${u.email}`),
    `  operator Platform Ops    ${r.operator.email}`,
  ];
  if (Object.keys(r.hostTokens).length) {
    lines.push(
      '',
      'Host tokens (shown once; use with a mock host agent):',
      ...Object.entries(r.hostTokens).map(([k, v]) => `  ${k.padEnd(8)} ${v}`),
    );
  }
  if (Object.keys(r.agentTokens).length) {
    lines.push(
      '',
      'AI agent MCP tokens (shown once):',
      ...Object.entries(r.agentTokens).map(([k, v]) => `  ${k.padEnd(14)} ${v}`),
    );
  }
  console.log(lines.join('\n'));
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const db = createDb(undefined, 4);
  (async () => {
    await runMigrations(db);
    const r = await seedDemo(db, { reset: process.argv.includes('--reset') });
    printCredentials(r);
  })()
    .catch((e) => {
      console.error('seed failed:', e instanceof Error ? e.stack : e);
      process.exitCode = 1;
    })
    .finally(() => db.$client.end());
}
