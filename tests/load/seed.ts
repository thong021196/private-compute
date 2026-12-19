/**
 * Scale dataset: 3,000 organisations / 10,000 users (+ hosts, machines, AI agents, audit history).
 * Usage: DATABASE_URL=postgres://pc@127.0.0.1:54329/pc_load tsx tests/load/seed.ts
 * Writes tests/load/results/sessions.json with authenticated session tokens for the load runner.
 */
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const HERE = dirname(fileURLToPath(import.meta.url));
const url = process.env.DATABASE_URL ?? 'postgres://pc@127.0.0.1:54329/pc_load';
const AUDIT_ROWS = Number(process.env.AUDIT_ROWS ?? 500_000);
const SESSIONS = Number(process.env.SESSIONS ?? 600);

// Deterministic PRNG so runs are comparable.
let seed = 20261219;
const rnd = () => {
  seed = (seed * 1103515245 + 12345) & 0x7fffffff;
  return seed / 0x7fffffff;
};
const pick = <T>(a: readonly T[]): T => a[Math.floor(rnd() * a.length)] as T;
const pad = (n: number, w = 6) => String(n).padStart(w, '0');
const sha = (s: string) => createHash('sha256').update(s).digest('hex');

const FIRST = [
  'An',
  'Bình',
  'Chi',
  'Dũng',
  'Giang',
  'Hà',
  'Hải',
  'Hạnh',
  'Hiếu',
  'Hoa',
  'Hùng',
  'Khoa',
  'Lan',
  'Linh',
  'Long',
  'Mai',
  'Minh',
  'Nam',
  'Nga',
  'Ngọc',
  'Phúc',
  'Quân',
  'Sơn',
  'Tâm',
  'Thảo',
  'Thu',
  'Trang',
  'Tuấn',
  'Vy',
  'Yến',
];
const LAST = ['Nguyễn', 'Trần', 'Lê', 'Phạm', 'Hoàng', 'Vũ', 'Đỗ', 'Bùi', 'Đặng', 'Ngô'];
const ORGA = [
  'An Phát',
  'Hoà Bình',
  'Minh Long',
  'Sao Mai',
  'Đại Việt',
  'Kim Ngân',
  'Thành Công',
  'Phương Nam',
  'Bảo Tín',
  'Hải Đăng',
  'Tân Thịnh',
  'Ngọc Lan',
  'Việt Hưng',
  'Trường Sơn',
  'Hồng Hà',
];
const ORGB = ['Công ty', 'Văn phòng luật', 'Kế toán', 'Kiến trúc', 'Thương mại', 'Nha khoa', 'Logistics'];

// Size distribution: exactly 3,000 orgs and 10,000 users.
const BUCKETS: [orgs: number, users: number][] = [
  [1200, 1],
  [900, 2],
  [520, 4],
  [280, 8],
  [90, 20],
  [10, 88],
];

const policies = {
  login: { requireMfa: true, passkey: true, totp: true, sms: false, sessionHours: 12 },
  session: {
    clipboardOut: false,
    clipboardIn: true,
    download: true,
    upload: true,
    print: false,
    watermark: true,
    from: 'anywhere',
    idleLockMinutes: 15,
    selfAddPhysical: true,
  },
  remote: { alwaysAsk: true, banner: true, audit: true, vendorSupportUntil: null },
  ai: { employeeAttach: true, maxPerMachine: 1, keepOn: true, blockWeb: true, recordDays: 30 },
  backup: {
    offsite: 'pc_cloud',
    schedule: 'daily_2300',
    keepDaily: 14,
    keepWeekly: 8,
    keepMonthly: 12,
    immutableDays: 30,
    autoFailover: true,
    keyFingerprint: '7A:3F:91:0C:E4:C2',
  },
};

type Row = (string | number | boolean | null | Date)[];

async function insert(client: pg.PoolClient, table: string, cols: string[], rows: Row[], chunk = 2000) {
  for (let i = 0; i < rows.length; i += chunk) {
    const part = rows.slice(i, i + chunk);
    const params: unknown[] = [];
    const tuples = part.map(
      (r) =>
        `(${r
          .map((v) => {
            params.push(v);
            return `$${params.length}`;
          })
          .join(',')})`,
    );
    await client.query(`INSERT INTO ${table} (${cols.join(',')}) VALUES ${tuples.join(',')}`, params);
  }
}

async function main() {
  const pool = new pg.Pool({ connectionString: url, max: 4 });
  const client = await pool.connect();
  const t0 = Date.now();
  const exists = await client.query("SELECT to_regclass('public.orgs') AS t");
  if (!exists.rows[0]?.t) throw new Error('Run migrations first (npm run migrate -w @pc/core with DATABASE_URL set).');
  await client.query('SET session_replication_role = replica'); // skip FK + append-only triggers while bulk loading
  for (const t of [
    'audit_events',
    'jobs',
    'view_requests',
    'backups',
    'machine_access',
    'ai_agents',
    'machines',
    'templates',
    'hosts',
    'group_members',
    'groups',
    'sessions',
    'memberships',
    'users',
    'orgs',
  ]) {
    await client.query(`TRUNCATE ${t} CASCADE`);
  }

  const orgs: Row[] = [],
    users: Row[] = [],
    members: Row[] = [],
    hosts: Row[] = [],
    tpls: Row[] = [],
    machines: Row[] = [],
    agents: Row[] = [],
    access: Row[] = [];
  const orgUsers = new Map<string, string[]>();
  const orgHosts = new Map<string, string[]>();
  let o = 0,
    u = 0,
    h = 0,
    m = 0,
    a = 0;
  const now = Date.now();

  for (const [orgCount, size] of BUCKETS) {
    for (let k = 0; k < orgCount; k++) {
      o++;
      const orgId = `org_ld${pad(o)}`;
      const name = `${pick(ORGB)} ${pick(ORGA)} ${o}`;
      const created = new Date(now - Math.floor(rnd() * 400) * 86400_000);
      orgs.push([
        orgId,
        name,
        `org-${o}`,
        size >= 20 ? 'enterprise' : size >= 4 ? 'standard' : 'trial',
        o % 5 === 0 ? 'en' : 'vi',
        'Asia/Ho_Chi_Minh',
        JSON.stringify(policies),
        created,
      ]);
      const ids: string[] = [];
      for (let j = 0; j < size; j++) {
        u++;
        const userId = `usr_ld${pad(u)}`;
        ids.push(userId);
        users.push([
          userId,
          `user${u}@org${o}.example`,
          `${pick(LAST)} ${pick(FIRST)}`,
          o % 5 === 0 ? 'en' : 'vi',
          false,
          created,
        ]);
        const role = j === 0 ? 'owner' : j === 1 && size >= 4 ? 'admin' : j === 2 && size >= 8 ? 'support' : 'member';
        members.push([orgId, userId, role, 'active', created, new Date(now - Math.floor(rnd() * 72) * 3600_000)]);
      }
      orgUsers.set(orgId, ids);
      const hostCount =
        1 +
        (size >= 4 ? 1 : 0) +
        (size >= 8 ? 1 : 0) -
        (size === 4 && rnd() < 0.6 ? 1 : 0) +
        (size >= 20 ? Math.ceil(size / 40) : 0);
      const hs: string[] = [];
      for (let j = 0; j < hostCount; j++) {
        h++;
        const hostId = `hst_ld${pad(h)}`;
        hs.push(hostId);
        const offline = h % 350 === 0;
        hosts.push([
          hostId,
          orgId,
          `Server ${j + 1}`,
          'Office',
          j % 3 === 2 ? 'proxmox' : 'hyperv',
          offline ? 'offline' : 'online',
          'Windows Server 2022',
          16,
          65536,
          2000,
          900 + Math.floor(rnd() * 900),
          Math.floor(rnd() * 60),
          h % 7 === 0 ? '2.3.9' : '2.4.1',
          sha(`host-token-${h}`),
          new Date(now - (offline ? 3600_000 : Math.floor(rnd() * 25_000))),
          created,
        ]);
      }
      orgHosts.set(orgId, hs);
      const tplId = `tpl_ld${pad(o)}`;
      const tplAgent = `tpl_la${pad(o)}`;
      tpls.push([tplId, orgId, 'Office standard', 'Windows 11 Pro', 'Office, Chrome', false, '9000', created]);
      tpls.push([tplAgent, orgId, 'AI agent Windows', 'Windows 11 Pro', 'Browser, Python, MCP', true, '9001', created]);
      for (const userId of ids) {
        m++;
        machines.push([
          `mch_ld${pad(m, 7)}`,
          orgId,
          `PC ${m}`,
          'employee',
          pick(hs),
          tplId,
          userId,
          null,
          'Windows 11 Pro',
          4,
          8192,
          120,
          rnd() < 0.8 ? 'running' : 'stopped',
          rnd() < 0.9 ? 'cloud' : 'local',
          new Date(now - Math.floor(rnd() * 200) * 86400_000),
        ]);
      }
      if (size >= 4) {
        m++;
        const shared = `mch_ld${pad(m, 7)}`;
        machines.push([
          shared,
          orgId,
          `Shared ${m}`,
          'shared',
          pick(hs),
          tplId,
          null,
          null,
          'Windows 11 Pro',
          2,
          4096,
          80,
          'running',
          'cloud',
          created,
        ]);
        for (const userId of ids.slice(0, 3)) access.push([shared, userId]);
      }
      if (size >= 8 && rnd() < 0.5) {
        m++;
        machines.push([
          `mch_ld${pad(m, 7)}`,
          orgId,
          `Office desk ${m}`,
          'physical',
          null,
          null,
          ids[1] ?? ids[0] ?? null,
          null,
          'Windows 11 Pro',
          4,
          16384,
          512,
          'running',
          'na',
          created,
        ]);
      }
      const agentCount =
        size === 1
          ? rnd() < 0.15
            ? 1
            : 0
          : size === 2
            ? rnd() < 0.55
              ? 1
              : 0
            : Math.min(1 + Math.floor(size / 10), 9);
      for (let j = 0; j < agentCount; j++) {
        a++;
        m++;
        const agentId = `agt_ld${pad(a)}`;
        const machineId = `mch_ld${pad(m, 7)}`;
        machines.push([
          machineId,
          orgId,
          `AI-${a}`,
          'agent',
          pick(hs),
          tplAgent,
          null,
          agentId,
          'Windows 11 Pro',
          2,
          4096,
          80,
          'running',
          'cloud',
          created,
        ]);
        agents.push([
          agentId,
          orgId,
          `Assistant ${a}`,
          `assistant-${a}`,
          pick(['Claude', 'ChatGPT', 'Hermes', 'Claude Code']),
          ids[0] ?? '',
          machineId,
          false,
          rnd() < 0.8 ? 'active' : 'resting',
          'Daily report',
          sha(`agent-token-${a}`),
          JSON.stringify({
            folders: [{ path: 'D:\\Data', mode: 'write' }],
            web: ['*.example.com'],
            apps: [],
            trashOnly: true,
            hours: 'always',
            emailExternal: false,
            shell: false,
          }),
          created,
        ]);
      }
    }
  }

  await client.query('BEGIN');
  await insert(client, 'orgs', ['id', 'name', 'slug', 'plan', 'locale', 'timezone', 'settings', 'created_at'], orgs);
  await insert(client, 'users', ['id', 'email', 'name', 'locale', 'is_operator', 'created_at'], users);
  await insert(client, 'memberships', ['org_id', 'user_id', 'role', 'status', 'created_at', 'last_seen_at'], members);
  await insert(
    client,
    'hosts',
    [
      'id',
      'org_id',
      'name',
      'location',
      'platform',
      'status',
      'os',
      'cpu_cores',
      'ram_mb',
      'disk_gb',
      'disk_used_gb',
      'cpu_pct',
      'agent_version',
      'token_hash',
      'last_seen_at',
      'created_at',
    ],
    hosts,
  );
  await insert(
    client,
    'templates',
    ['id', 'org_id', 'name', 'os', 'apps', 'for_agents', 'source_ref', 'created_at'],
    tpls,
  );
  await insert(
    client,
    'machines',
    [
      'id',
      'org_id',
      'name',
      'kind',
      'host_id',
      'template_id',
      'owner_user_id',
      'agent_id',
      'os',
      'vcpu',
      'ram_mb',
      'disk_gb',
      'status',
      'backup_mode',
      'created_at',
    ],
    machines,
  );
  await insert(client, 'machine_access', ['machine_id', 'user_id'], access);
  await insert(
    client,
    'ai_agents',
    [
      'id',
      'org_id',
      'name',
      'slug',
      'tool',
      'owner_user_id',
      'machine_id',
      'on_employee_machine',
      'status',
      'task',
      'token_hash',
      'scopes',
      'created_at',
    ],
    agents,
  );
  await client.query('COMMIT');

  // Audit history: generated server-side for speed.
  const orgIds = orgs.map((r) => r[0] as string);
  await client.query(
    `INSERT INTO audit_events (org_id, at, actor_type, actor_id, actor_label, action, target_type, target_id, target_label, result, ip, meta)
     SELECT (ARRAY[${orgIds.map((_, i) => `$${i + 1}`).join(',')}])[1 + (g % ${orgIds.length})],
            now() - (g || ' seconds')::interval * 37,
            (ARRAY['user','agent','system','host'])[1 + (g % 4)]::actor_type,
            'usr_ld' || lpad(((g % 10000) + 1)::text, 6, '0'), 'Load user ' || (g % 10000),
            (ARRAY['machine.power','auth.login','desktop.open','agent.action','backup.run','member.invite'])[1 + (g % 6)],
            'machine', 'mch_ld' || lpad(((g % 13000) + 1)::text, 7, '0'), 'PC ' || (g % 13000),
            (ARRAY['ok','ok','ok','ok','ok','blocked','warn'])[1 + (g % 7)]::audit_result, '10.0.0.1', '{}'::jsonb
     FROM generate_series(1, ${AUDIT_ROWS}) g`,
    orgIds,
  );

  // Authenticated sessions for the load runner (MFA already passed).
  const sessions: { token: string; userId: string; orgId: string; role: string }[] = [];
  const sessRows: Row[] = [];
  const allMembers = members.map((r) => ({ orgId: r[0] as string, userId: r[1] as string, role: r[2] as string }));
  for (let i = 0; i < SESSIONS; i++) {
    const mem = allMembers[Math.floor(rnd() * allMembers.length)];
    if (!mem) continue;
    const token = randomBytes(32).toString('base64url');
    sessions.push({ token, ...mem });
    sessRows.push([
      sha(token),
      mem.userId,
      mem.orgId,
      true,
      '127.0.0.1',
      'load-test',
      new Date(),
      new Date(now + 12 * 3600_000),
    ]);
  }
  await insert(
    client,
    'sessions',
    ['id', 'user_id', 'org_id', 'mfa_passed', 'ip', 'user_agent', 'created_at', 'expires_at'],
    sessRows,
  );
  await client.query('SET session_replication_role = origin');
  // VACUUM sets the visibility map so count(*) / keyset scans can be index-only from the first request.
  await client.query('VACUUM (ANALYZE)');

  const counts =
    await client.query(`SELECT (SELECT count(*) FROM orgs) orgs, (SELECT count(*) FROM users) users, (SELECT count(*) FROM hosts) hosts,
    (SELECT count(*) FROM machines) machines, (SELECT count(*) FROM ai_agents) agents, (SELECT count(*) FROM audit_events) audit`);
  client.release();
  await pool.end();
  const out = join(HERE, 'results');
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, 'sessions.json'), JSON.stringify(sessions));
  const summary = { ...counts.rows[0], seconds: Math.round((Date.now() - t0) / 1000) };
  writeFileSync(join(out, 'seed-summary.json'), JSON.stringify(summary, null, 2));
  console.log('seeded', summary);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
