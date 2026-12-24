/**
 * Service contracts shared by apps/web (UI + REST), apps/gateway and tests.
 * Implementations live in src/services/*.ts and are exported from src/index.ts.
 * Rules: every function takes a Ctx first, enforces tenancy + RBAC, writes an audit
 * event for every mutation, and throws AppError (see errors.ts) on failure.
 */
import type { Db } from './db';

// ---------- Context ----------
export type Role = 'owner' | 'admin' | 'support' | 'member';

export type Actor =
  | { type: 'user'; userId: string; orgId: string; role: Role; label: string }
  | { type: 'agent'; agentId: string; orgId: string; label: string }
  | { type: 'host'; hostId: string; orgId: string; label: string }
  | { type: 'operator'; userId: string; label: string }
  | { type: 'system'; label: string };

export interface Ctx {
  db: Db;
  actor: Actor;
  ip?: string | null;
  now?: () => Date; // injectable clock for tests
  /** Additive (set by ctxFromSession): network policy status for this request (session.from / officeCidrs). */
  network?: { from: OrgPolicies['session']['from']; allowed: boolean };
  /** Additive (set by ctxFromSession): sha256 id of the web session, so an open desktop ends with it. */
  sessionId?: string;
  /** Additive (set by ctxFromSession): the session id must be rotated (privilege changed). See auth.rotateSessionIfDue. */
  sessionRotationDue?: boolean;
}

// ---------- Common ----------
export interface Page<T> {
  items: T[];
  nextCursor: string | null;
  total: number;
}
export interface ListQuery {
  q?: string;
  cursor?: string | null;
  limit?: number; // 1..100, default 25
}

// ---------- DTOs ----------
export interface OrgPolicies {
  login: { requireMfa: true; passkey: boolean; totp: boolean; sms: boolean; sessionHours: 8 | 12 | 24 };
  session: {
    clipboardOut: boolean;
    clipboardIn: boolean;
    download: boolean;
    upload: boolean;
    print: boolean;
    watermark: boolean;
    from: 'anywhere' | 'office' | 'office_vpn';
    idleLockMinutes: 15 | 30 | 60;
    selfAddPhysical: boolean;
    /** Additive: office (and VPN egress) networks, IPv4/IPv6 CIDR. Required when `from` is not 'anywhere'. */
    officeCidrs: string[];
  };
  remote: { alwaysAsk: true; banner: true; audit: true; vendorSupportUntil: string | null };
  ai: { employeeAttach: boolean; maxPerMachine: 1 | 2 | 3; keepOn: boolean; blockWeb: true; recordDays: 0 | 30 };
  backup: {
    offsite: 'pc_cloud' | 's3';
    s3?: {
      endpoint: string;
      bucket: string;
      accessKeyId: string;
      objectLock: boolean;
      /** Additive, server-managed: a secret access key is stored encrypted (never returned). */
      secretKeySet?: boolean;
      /** Additive, write-only (policy PATCH): stored encrypted in org_secrets; `null` removes it. Never returned. */
      secretAccessKey?: string | null;
    };
    schedule: 'daily_2300' | 'twice_daily';
    keepDaily: number;
    keepWeekly: number;
    keepMonthly: number;
    immutableDays: 30 | 90;
    autoFailover: boolean;
    keyFingerprint: string;
  };
  /**
   * Additive: spend cap for Private Compute cloud usage (cloud backup + cloud failover), owner-only.
   * Changed through BillingService.setCloudCap (PATCH /org/policies refuses this key). Always filled by readPolicies.
   */
  billing?: { cloudCapVnd: number | null; onCap: 'notify' | 'stop_new_backups' };
}

export interface OrgDto {
  id: string;
  name: string;
  slug: string;
  plan: string;
  locale: 'en' | 'vi';
  timezone: string;
  policies: OrgPolicies;
  createdAt: string;
}

export interface MemberDto {
  userId: string;
  email: string;
  name: string;
  role: Role;
  status: 'active' | 'invited' | 'suspended';
  groups: string[];
  machineCount: number;
  mfa: 'passkey' | 'totp' | 'passkey+totp' | 'none';
  lastSeenAt: string | null;
  /** Additive: membership creation time. */
  joinedAt?: string;
}

export interface InvitePreview {
  orgId: string;
  orgName: string;
  orgLocale: 'en' | 'vi';
  inviterName: string | null;
  email: string;
  role: Role;
  expiresAt: string;
  status: 'pending' | 'accepted' | 'expired';
}

export interface GroupDto {
  id: string;
  name: string;
  memberCount: number;
  templateId: string | null;
  autoProvision: boolean;
}

export interface HostDto {
  id: string;
  name: string;
  location: string;
  platform: 'hyperv' | 'proxmox' | 'mock';
  status: 'registering' | 'online' | 'offline';
  os: string;
  cpuCores: number;
  cpuPct: number;
  ramMb: number;
  ramAllocatedMb: number;
  diskGb: number;
  diskUsedGb: number;
  machineCount: number;
  agentVersion: string;
  lastSeenAt: string | null;
  createdAt: string;
  /** Additive: last known LAN/public address reported at registration. */
  ip?: string | null;
}

export type MachineKind = 'employee' | 'shared' | 'agent' | 'physical';
export type MachineStatus = 'creating' | 'running' | 'stopped' | 'error' | 'deleting';

export interface MachineDto {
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
  owner: { userId: string; name: string } | null;
  agent: { id: string; name: string } | null;
  accessCount: number; // shared machines
  backupMode: 'cloud' | 'local' | 'none' | 'na';
  lastBackupAt: string | null;
  createdAt: string;
  /** Physical PCs: false until the Private Compute app is installed on the computer (nothing can open it before). */
  linked: boolean;
}

export interface TemplateDto {
  id: string;
  name: string;
  os: string;
  apps: string;
  forAgents: boolean;
  usedBy: number;
}

export interface AgentScopes {
  folders: { path: string; mode: 'read' | 'write' }[];
  web: string[]; // allowlist patterns, e.g. "*.minhan.vn"
  apps: string[];
  trashOnly: boolean; // never hard-delete files
  hours: 'always' | 'office';
  emailExternal: boolean;
  shell: boolean;
}

export interface AgentDto {
  id: string;
  name: string;
  slug: string;
  tool: string;
  owner: { userId: string; name: string };
  machine: { id: string; name: string } | null;
  onEmployeeMachine: boolean;
  status: 'active' | 'paused' | 'stopped' | 'resting';
  task: string;
  scopes: AgentScopes;
  mcpUrl: string;
  createdAt: string;
  /** Additive: when the current MCP token was issued. */
  tokenCreatedAt?: string;
}

export interface JobDto {
  id: string;
  type: string;
  status: 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled';
  progress: number;
  step: string;
  machineId: string | null;
  hostId: string | null;
  batchId: string | null;
  error: string | null;
  /** Additive: stable failure reason (JOB_ERROR_CODES in @pc/protocol), null when none was reported. */
  errorCode?: string | null;
  /** Additive: restore_file jobs report where the file/folder was put on the machine. */
  restoredTo?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ViewRequestDto {
  id: string;
  machineId: string;
  requester: { userId: string; name: string };
  mode: 'view' | 'control';
  reason: string;
  status: 'pending' | 'accepted' | 'denied' | 'ended' | 'expired';
  expiresAt: string;
  /** Additive: machine display name. */
  machineName?: string;
}

export interface AuditDto {
  id: number;
  at: string;
  actorType: 'user' | 'agent' | 'system' | 'host';
  actorLabel: string;
  action: string;
  targetType: string | null;
  targetLabel: string;
  result: 'ok' | 'blocked' | 'warn' | 'failed';
  ip: string | null;
  meta: Record<string, unknown>;
}

export interface OverviewDto {
  machines: { total: number; running: number; stopped: number; physical: number };
  members: { total: number; invited: number };
  agents: { total: number; active: number; resting: number };
  hosts: { total: number; online: number };
  attention: {
    kind: 'disk' | 'backup' | 'invite' | 'host_offline';
    severity: 'warn' | 'info' | 'error';
    targetId: string;
    data: Record<string, string | number>;
  }[];
  activeAgents: AgentDto[];
  recentAudit: AuditDto[];
  /** Additive: with `opts.topHosts` — newest hosts with capacity (as hosts.listHosts). */
  topHosts?: HostDto[];
  /** Additive: with `opts.desktopSessionsSince` — `desktop.open` events since then, newest first (as audit.list). */
  desktopSessions?: AuditDto[];
  setup: {
    hostConnected: boolean;
    templateCreated: boolean;
    memberInvited: boolean;
    agentAdded: boolean;
    backupOffsite: boolean;
    ssoConnected: boolean;
  };
}

export interface UsageDto {
  periodStart: string;
  periodEnd: string;
  users: number;
  agents: number;
  cloudBackupGb: number;
  failoverHours: number;
}

export interface DesktopGrant {
  token: string; // encrypted, single use, 60 s
  wsUrl: string; // gateway desktop tunnel URL
  expiresAt: string;
  mode: 'use' | 'view' | 'control';
  watermark: string | null;
}

// ---------- Service surface ----------
export interface AuthService {
  /** Sends a 6-digit code to the email (writes outbox). Rate limited: 5 per 15 min per email. */
  requestEmailCode(db: Db, input: { email: string; purpose: 'signup' | 'login'; ip?: string }): Promise<{ sent: true }>;
  /** Verifies code (max 5 attempts). Creates the user for signup. Returns a session token with mfaPassed=false. */
  verifyEmailCode(
    db: Db,
    input: { email: string; code: string; name?: string; locale?: 'en' | 'vi'; ip?: string; userAgent?: string },
  ): Promise<{ sessionToken: string; userId: string; isNew: boolean; needsMfaSetup: boolean }>;
  beginTotpSetup(db: Db, userId: string): Promise<{ secret: string; otpauthUrl: string }>;
  /** Additive: `opts.rotate` → MFA completion rotates the session id (new token returned as `sessionToken`). */
  confirmTotp(
    db: Db,
    sessionToken: string,
    code: string,
    opts?: RotateOpts,
  ): Promise<{ recoveryCodes: string[]; sessionToken?: string }>;
  verifyTotp(
    db: Db,
    sessionToken: string,
    code: string,
    opts?: RotateOpts,
  ): Promise<{ ok: true; sessionToken?: string }>;
  useRecoveryCode(
    db: Db,
    sessionToken: string,
    code: string,
    opts?: RotateOpts,
  ): Promise<{ ok: true; sessionToken?: string }>;
  passkeyRegistrationOptions(db: Db, userId: string, rpId: string, origin: string): Promise<unknown>;
  passkeyRegistrationVerify(
    db: Db,
    sessionToken: string,
    response: unknown,
    rpId: string,
    origin: string,
    opts?: RotateOpts,
  ): Promise<{ ok: true; recoveryCodes: string[]; sessionToken?: string }>;
  passkeyAuthOptions(db: Db, email: string, rpId: string): Promise<unknown>;
  passkeyAuthVerify(
    db: Db,
    email: string,
    response: unknown,
    rpId: string,
    origin: string,
    meta: { ip?: string; userAgent?: string },
  ): Promise<{ sessionToken: string; userId: string }>;
  /** Resolves a session cookie. Returns null when missing/expired. */
  getSession(
    db: Db,
    sessionToken: string,
  ): Promise<{ userId: string; orgId: string | null; mfaPassed: boolean; expiresAt: Date } | null>;
  /** Additive: `opts.rotate` issues a new session id (returned) and invalidates the old one atomically. */
  switchOrg(db: Db, sessionToken: string, orgId: string, opts?: RotateOpts): Promise<{ sessionToken?: string }>;
  logout(db: Db, sessionToken: string): Promise<void>;
  /** Builds a Ctx for the session's current org (throws UNAUTHENTICATED / MFA_REQUIRED / FORBIDDEN). */
  ctxFromSession(db: Db, sessionToken: string, ip?: string | null): Promise<Ctx>;
  /** Additive: user + session facts for /api/v1/me (works before MFA and without an org). */
  whoami(db: Db, sessionToken: string): Promise<WhoAmI>;
  /** Additive: Ctx for the operator console (users.is_operator + MFA). */
  operatorCtxFromSession(db: Db, sessionToken: string, ip?: string | null): Promise<Ctx>;
  /** Additive: housekeeping of expired sessions/codes/challenges/rate-limit windows. */
  purgeExpired(db: Db): Promise<void>;
  /** Additive: replaces the session id now (old token dies immediately). UNAUTHENTICATED when missing/expired. */
  rotateSession(db: Db, sessionToken: string): Promise<{ sessionToken: string }>;
  /**
   * Additive: rotates only when a privilege change flagged the session (Ctx.sessionRotationDue). The old token keeps
   * working for `graceSec` (default 60 s) so parallel requests do not fail. Null when nothing was due.
   */
  rotateSessionIfDue(db: Db, sessionToken: string, graceSec?: number): Promise<{ sessionToken: string } | null>;
  /** Additive: ends every session of the signed-in user in every organisation (this device included). */
  logoutEverywhere(db: Db, sessionToken: string): Promise<{ ended: number }>;
}

export interface RotateOpts {
  rotate?: boolean;
}

export interface WhoAmI {
  user: { id: string; email: string; name: string; locale: 'en' | 'vi'; isOperator: boolean };
  session: {
    orgId: string | null;
    mfaPassed: boolean;
    expiresAt: string;
    /** Additive: first factor of this session. */
    authMethod?: 'email' | 'passkey' | 'sso';
    /** Additive: SSO sessions are pinned to the connection's organisation. */
    pinnedOrgId?: string | null;
  };
  mfa: { totp: boolean; passkeys: number; recoveryCodesLeft: number };
}

export interface OrgService {
  createOrg(db: Db, input: { ownerUserId: string; name: string; slug: string; locale?: 'en' | 'vi' }): Promise<OrgDto>;
  getOrg(ctx: Ctx): Promise<OrgDto>;
  updateOrg(ctx: Ctx, patch: Partial<Pick<OrgDto, 'name' | 'slug' | 'locale' | 'timezone'>>): Promise<OrgDto>;
  updatePolicies(ctx: Ctx, patch: DeepPartial<OrgPolicies>): Promise<OrgPolicies>;
  listMyOrgs(db: Db, userId: string): Promise<{ id: string; name: string; slug: string; role: Role }[]>;
  /** `opts` (additive, for the overview page): also return the newest hosts and recent desktop sessions in the same query. */
  overview(
    ctx: Ctx,
    opts?: { topHosts?: number; desktopSessionsSince?: string; desktopSessionsLimit?: number },
  ): Promise<OverviewDto>;
  usage(ctx: Ctx): Promise<UsageDto>;
  deleteOrg(ctx: Ctx, confirmName: string): Promise<void>;
  /** Additive: owner hands ownership to an active member and becomes admin. */
  transferOwnership(ctx: Ctx, toUserId: string): Promise<void>;
  /**
   * Additive (performance): everything the app shell (sidebar + header) needs in ONE query — the current org,
   * the signed-in user's orgs, their name/email and, with `counts: true`, the admin sidebar totals.
   */
  shell(ctx: Ctx, opts?: { counts?: boolean; account?: boolean }): Promise<ShellDto>;
}

export interface ShellDto {
  org: OrgDto;
  orgs: { id: string; name: string; slug: string; role: Role }[];
  me: { userId: string; name: string; email: string };
  /** Admin sidebar totals (same definitions as OverviewDto: people excludes suspended members). */
  counts: { machines: number; hosts: number; people: number; agents: number } | null;
  /**
   * With `account: true` (employee portal account card): the user's sign-in factors (as WhoAmI.mfa) and their
   * signed-in devices in this org (as members.listSessions for oneself).
   */
  account: { mfa: { totp: boolean; passkeys: number; recoveryCodesLeft: number }; sessions: SessionDto[] } | null;
}

export interface MemberService {
  listMembers(
    ctx: Ctx,
    q: ListQuery & { role?: Role | 'admin_any'; status?: 'invited' | 'active' | 'suspended'; groupId?: string },
  ): Promise<Page<MemberDto>>;
  getMember(ctx: Ctx, userId: string): Promise<MemberDto>;
  /** Additive (performance): the people-list filter chip totals in one grouped query (staff only). */
  countMembers(ctx: Ctx): Promise<{ all: number; admin: number; staff: number; invited: number }>;
  invite(
    ctx: Ctx,
    input: { emails: string[]; role: Role; groupId?: string | null; provisionMachine?: boolean },
  ): Promise<{ invited: number; skipped: string[] }>;
  acceptInvite(db: Db, input: { token: string; userId: string }): Promise<{ orgId: string }>;
  resendInvite(ctx: Ctx, email: string): Promise<void>;
  /** Additive: public invite landing data (the token is the secret). */
  previewInvite(db: Db, token: string): Promise<InvitePreview>;
  updateMember(ctx: Ctx, userId: string, patch: { role?: Role; groupIds?: string[] }): Promise<MemberDto>;
  /** Offboarding: suspend + end sessions + reassign machine/agents. Reversible for 30 days via reactivate. */
  offboard(
    ctx: Ctx,
    userId: string,
    input: { machine: 'transfer' | 'keep_off' | 'delete_30d'; transferTo?: string; agentsTo?: string | null },
  ): Promise<void>;
  reactivate(ctx: Ctx, userId: string): Promise<void>;
  listGroups(ctx: Ctx): Promise<GroupDto[]>;
  createGroup(
    ctx: Ctx,
    input: { name: string; templateId?: string | null; autoProvision?: boolean },
  ): Promise<GroupDto>;
  /** Additive: what an offboarding will affect (wizard preview). */
  offboardPreview(
    ctx: Ctx,
    userId: string,
  ): Promise<{
    machines: { id: string; name: string; kind: string; status: string }[];
    agents: { id: string; name: string; status: string }[];
  }>;
  /** Additive: a member's signed-in devices in this org (admin or self). */
  listSessions(ctx: Ctx, userId: string): Promise<SessionDto[]>;
  /** Additive: ends every session of the member in this org (admin or self). */
  signOutEverywhere(ctx: Ctx, userId: string): Promise<{ ended: number }>;
  /** Additive: removes the member's MFA factors so they enrol again (lost phone). Guarded, see docs. */
  resetLogin(ctx: Ctx, userId: string): Promise<void>;
}

export interface SessionDto {
  id: string; // short, non-secret handle (prefix of the stored hash)
  createdAt: string;
  expiresAt: string;
  ip: string | null;
  userAgent: string | null;
  mfaPassed: boolean;
}

export interface HostService {
  createRegistrationCode(ctx: Ctx): Promise<{ code: string; expiresAt: string }>; // e.g. PCR-7F3K-92QD-LM8X, 24h, single use
  /**
   * One-time code for the Windows installer on an office PC. Employees create it for themselves (policy
   * session.selfAddPhysical); admins for anyone, or for nobody yet (`ownerUserId: null`, assigned later).
   */
  createPcCode(
    ctx: Ctx,
    input?: { ownerUserId?: string | null },
  ): Promise<{ id: string; code: string; expiresAt: string }>;
  /** Did the PC of this code (made by the same person) connect yet? */
  pcCodeStatus(ctx: Ctx, id: string): Promise<{ machine: MachineDto | null; expired: boolean }>;
  /** Called by gateway when a host agent registers with a code. Returns the long-lived host token (shown once). */
  registerHost(
    db: Db,
    input: {
      code: string;
      name: string;
      platform: 'hyperv' | 'proxmox' | 'mock' | 'pc';
      os: string;
      cpuCores: number;
      ramMb: number;
      diskGb: number;
      agentVersion: string;
      ip?: string;
    },
  ): Promise<{ hostId: string; orgId: string; token: string }>;
  authenticateHost(db: Db, token: string): Promise<{ hostId: string; orgId: string } | null>;
  /** Batched heartbeat write (gateway coalesces). */
  recordHeartbeats(
    db: Db,
    beats: {
      hostId: string;
      cpuPct: number;
      diskUsedGb: number;
      at: Date;
      vms?: { externalRef: string; status: 'running' | 'stopped' }[];
    }[],
  ): Promise<void>;
  markStaleHostsOffline(db: Db, olderThanMs: number): Promise<{ hostId: string; orgId: string }[]>;
  /**
   * Additive: host agent reconnected (hello) — store its current hardware. Audits `host.capacity_change`
   * (with before/after) only when a value actually changed. Returns the changed field names.
   */
  updateCapacity(
    db: Db,
    hostId: string,
    input: { cpuCores: number; ramMb: number; diskGb: number; diskUsedGb: number; os?: string; agentVersion?: string },
  ): Promise<{ changed: string[] }>;
  listHosts(ctx: Ctx, q?: ListQuery): Promise<Page<HostDto>>;
  getHost(ctx: Ctx, hostId: string): Promise<HostDto>;
  updateHost(ctx: Ctx, hostId: string, patch: { name?: string; location?: string }): Promise<HostDto>;
  removeHost(ctx: Ctx, hostId: string): Promise<void>; // refuses while machines exist
}

export interface MachineService {
  listMachines(
    ctx: Ctx,
    q: ListQuery & {
      kind?: MachineKind;
      status?: MachineStatus;
      hostId?: string;
      mine?: boolean;
      ownerUserId?: string;
    },
  ): Promise<
    Page<MachineDto> & {
      counts: Record<MachineKind | 'all', number>;
      /** Additive: running machines among those counted (same filters as `counts.all`). */
      running?: number;
    }
  >;
  getMachine(ctx: Ctx, machineId: string): Promise<MachineDto>;
  /** Provision one or many machines (group). Validates host capacity. Creates jobs (create_vm) in one batch. */
  provision(
    ctx: Ctx,
    input: {
      target:
        | { type: 'user'; userId: string }
        | { type: 'group'; groupId: string }
        | { type: 'shared'; name: string; userIds: string[] }
        | { type: 'agent'; agentId?: string; name?: string };
      templateId: string;
      size: 'small' | 'medium' | 'large'; // 2/4GB/80, 4/8GB/120, 8/16GB/200
      hostId: string;
    },
  ): Promise<{ batchId: string; machineIds: string[]; jobIds: string[] }>;
  /** Physical PCs only: who uses this computer (admin). Open sessions on it end. */
  assignOwner(ctx: Ctx, machineId: string, userId: string | null): Promise<MachineDto>;
  power(ctx: Ctx, machineIds: string[], action: 'start' | 'stop' | 'restart'): Promise<{ jobIds: string[] }>;
  resize(ctx: Ctx, machineId: string, size: 'small' | 'medium' | 'medium_plus' | 'large'): Promise<{ jobId: string }>;
  rename(ctx: Ctx, machineId: string, name: string): Promise<MachineDto>;
  remove(ctx: Ctx, machineId: string, confirmName: string): Promise<{ jobId: string | null }>;
  setAccess(ctx: Ctx, machineId: string, userIds: string[]): Promise<void>; // shared machines only
  listTemplates(ctx: Ctx): Promise<TemplateDto[]>;
  createTemplate(
    ctx: Ctx,
    input: { name: string; os: string; apps: string; forAgents: boolean; sourceRef: string },
  ): Promise<TemplateDto>;
  /** Desktop access. Owner/shared user → 'use'. Admin/support on employee machine → requires accepted view request. Agent/shared machines → admins can view directly. */
  grantDesktop(
    ctx: Ctx,
    machineId: string,
    /** Additive: `mode` asks for a view-only (always allowed when any access is) or a control grant. */
    opts?: { viewRequestId?: string; mode?: 'view' | 'control' },
  ): Promise<DesktopGrant>;
  requestView(
    ctx: Ctx,
    machineId: string,
    input: { mode: 'view' | 'control'; reason: string },
  ): Promise<ViewRequestDto>;
  decideView(ctx: Ctx, requestId: string, decision: 'accept' | 'deny'): Promise<ViewRequestDto>; // only the machine owner
  endView(ctx: Ctx, requestId: string): Promise<void>;
  /** Requests waiting for my consent; with `active`, also the ones I accepted that are still running. */
  listPendingViewRequestsForMe(ctx: Ctx, opts?: { active?: boolean }): Promise<ViewRequestDto[]>;
  /** Additive: one view request (requester, machine owner or staff). */
  getViewRequest(ctx: Ctx, requestId: string): Promise<ViewRequestDto>;
  listJobs(
    ctx: Ctx,
    q: ListQuery & { batchId?: string; machineId?: string; status?: JobDto['status'] },
  ): Promise<Page<JobDto>>;
  /** Gateway → core: host agent reports progress. */
  updateJobFromHost(
    db: Db,
    hostId: string,
    update: {
      jobId: string;
      status: JobDto['status'];
      progress: number;
      step: string;
      error?: string;
      /** Additive: stable failure reason (unknown values are stored as INTERNAL). */
      errorCode?: string;
      result?: Record<string, unknown>;
    },
  ): Promise<void>;
  claimJobsForHost(
    db: Db,
    hostId: string,
    limit: number,
  ): Promise<{ id: string; type: string; machineId: string | null; payload: Record<string, unknown> }[]>;
  listBackups(
    ctx: Ctx,
    machineId: string,
  ): Promise<
    {
      id: string;
      startedAt: string;
      sizeBytes: number;
      offsite: boolean;
      status: string;
      finishedAt?: string | null;
      /** Additive: the host reported where the archive is, so files and the machine can be restored from it. */
      restorable?: boolean;
    }[]
  >;
  /** Additive result: `skippedForCap` = cloud backups not started because the spend cap is reached. */
  backupNow(ctx: Ctx, machineIds?: string[]): Promise<{ jobIds: string[]; skippedForCap?: number }>;
  backupStatus(ctx: Ctx): Promise<{
    rule32110: {
      copies: boolean;
      media: boolean;
      offsite: { ok: boolean; missing: { id: string; name: string }[] };
      immutable: boolean;
      restoreTest: { ok: boolean; at: string | null };
    };
    lastRunAt: string | null;
    offsiteGb: number;
    perMachine: {
      id: string;
      name: string;
      lastAt: string | null;
      sizeBytes: number;
      offsite: boolean;
      status: string;
    }[];
  }>;
  enableOffsite(ctx: Ctx, machineIds: string[]): Promise<void>;
  /** Additive: gateway sweeper — jobs claimed ('running') but silent for olderThanMs go back to 'queued'. */
  requeueStaleJobs(db: Db, olderThanMs: number): Promise<number>;
  /** Additive: sweeper — deletes machines whose offboarding grace period (delete_after) has passed. */
  purgeScheduledDeletions(db: Db): Promise<{ machineIds: string[] }>;
  /** Additive: people on a shared machine's access list. */
  getAccess(ctx: Ctx, machineId: string): Promise<{ userId: string; name: string; email: string }[]>;
}

export interface AgentService {
  listAgents(
    ctx: Ctx,
    q: ListQuery & { status?: 'active' | 'not_active'; onEmployeeMachine?: boolean; ownerUserId?: string },
  ): Promise<Page<AgentDto>>;
  /** Additive (performance): the agents-list filter chip totals in one grouped query (visibility as listAgents). */
  countAgents(ctx: Ctx): Promise<{ all: number; active: number; notActive: number; employee: number }>;
  getAgent(ctx: Ctx, agentId: string): Promise<AgentDto>;
  /** Returns the MCP token once. */
  createAgent(
    ctx: Ctx,
    input: {
      name: string;
      tool: string;
      ownerUserId: string;
      placement: 'new_machine' | 'connect_only' | 'employee_machine';
      machineId?: string;
      hostId?: string;
      templateId?: string;
      size?: 'small' | 'medium' | 'large';
      task?: string;
      scopes?: Partial<AgentScopes>;
    },
  ): Promise<{ agent: AgentDto; token: string }>;
  updateScopes(ctx: Ctx, agentId: string, scopes: Partial<AgentScopes>): Promise<AgentDto>;
  setStatus(ctx: Ctx, agentId: string, status: 'active' | 'paused' | 'stopped'): Promise<AgentDto>;
  stopAll(ctx: Ctx): Promise<{ stopped: number }>;
  resumeAll(ctx: Ctx): Promise<{ resumed: number }>;
  rotateToken(ctx: Ctx, agentId: string): Promise<{ token: string }>;
  authenticateAgent(
    db: Db,
    token: string,
  ): Promise<{
    agentId: string;
    orgId: string;
    status: string;
    scopes: AgentScopes;
    machineId: string | null;
    label: string;
  } | null>;
  /** Scope check used by the MCP gateway before forwarding a tool call. Writes an audit event (ok/blocked). */
  authorizeAction(
    ctx: Ctx,
    action: { tool: string; path?: string; url?: string; app?: string },
  ): Promise<{ allowed: boolean; reason?: string }>;
  /** Additive: agents attached to a machine. */
  listForMachine(ctx: Ctx, machineId: string): Promise<AgentDto[]>;
}

export interface AuditService {
  record(
    ctx: Ctx,
    e: {
      action: string;
      targetType?: string;
      targetId?: string;
      targetLabel?: string;
      result?: AuditDto['result'];
      meta?: Record<string, unknown>;
      orgId?: string | null;
    },
  ): Promise<void>;
  /** Additive filters: actorType 'host', action (exact, or prefix when it ends with '.'), result. */
  list(
    ctx: Ctx,
    q: ListQuery & {
      actorType?: 'user' | 'agent' | 'system' | 'host';
      since?: string;
      targetId?: string;
      action?: string;
      result?: AuditDto['result'];
    },
  ): Promise<Page<AuditDto>>;
  exportCsv(ctx: Ctx, q: { since?: string }): Promise<string>;
}

export interface OperatorService {
  platformStats(
    ctx: Ctx,
  ): Promise<{ orgs: number; users: number; agents: number; hosts: number; hostsOffline: number; machines: number }>;
  listOrgs(
    ctx: Ctx,
    q: ListQuery & { filter?: 'issue' | 'old_agent' | 'trial' },
  ): Promise<
    Page<{
      id: string;
      name: string;
      slug: string;
      plan: string;
      users: number;
      agents: number;
      hosts: number;
      hostsOffline: number;
      agentVersion: string;
      createdAt: string;
    }>
  >;
}

// ---------- Security & identity (additive) ----------
export type SsoProvider = 'google' | 'microsoft' | 'oidc';

export interface SsoDomainDto {
  domain: string;
  verified: boolean;
  verifiedAt: string | null;
  /** DNS TXT record to create to prove control of the domain. */
  txtName: string;
  txtValue: string;
}

export interface SsoConnectionDto {
  id: string;
  provider: SsoProvider;
  name: string;
  issuer: string;
  clientId: string;
  /** The client secret is write-only; this is always true once stored. */
  clientSecretSet: boolean;
  tenantId: string | null;
  allowedDomains: string[];
  domains: SsoDomainDto[];
  enabled: boolean;
  jitProvision: boolean;
  /** Redirect URI to register at the identity provider. */
  redirectUri: string;
  createdAt: string;
  updatedAt: string;
  lastTestedAt: string | null;
  lastTestOk: boolean | null;
  lastLoginAt: string | null;
}

export interface SsoConnectionInput {
  provider: SsoProvider;
  name?: string;
  /** Generic OIDC only (Google/Microsoft issuers are derived). */
  issuer?: string;
  /** Microsoft Entra ID directory (tenant) id, a GUID. */
  tenantId?: string;
  clientId: string;
  clientSecret: string;
  allowedDomains: string[];
  enabled?: boolean;
  /** Create memberships for unknown people from a verified domain (no invite needed). */
  jitProvision?: boolean;
}

export interface SsoTestResult {
  ok: boolean;
  issuer?: string;
  authorizationEndpoint?: string;
  tokenEndpoint?: string;
  jwksUri?: string;
  /** Stable reason when not ok: discovery_failed | issuer_mismatch | jwks_failed | invalid_discovery. */
  error?: string;
}

export interface SsoLoginResult {
  sessionToken: string;
  userId: string;
  orgId: string;
  locale: 'en' | 'vi';
  needsMfaSetup: boolean;
  /** Where the browser goes after the MFA step: /{locale}/app (staff) or /{locale}/me (member). */
  next: string;
  /** Path of the MFA step (always required after SSO): verify or set up. */
  redirect: string;
}

export interface SsoService {
  listConnections(ctx: Ctx): Promise<SsoConnectionDto[]>;
  createConnection(ctx: Ctx, input: SsoConnectionInput): Promise<SsoConnectionDto>;
  updateConnection(
    ctx: Ctx,
    connectionId: string,
    patch: Partial<Omit<SsoConnectionInput, 'provider'>>,
  ): Promise<SsoConnectionDto>;
  deleteConnection(ctx: Ctx, connectionId: string): Promise<void>;
  /** Fetches the discovery document + JWKS and records the result. */
  testConnection(ctx: Ctx, connectionId: string): Promise<SsoTestResult>;
  /** Checks the DNS TXT record for one of the connection's domains. */
  verifyDomain(ctx: Ctx, connectionId: string, domain: string): Promise<SsoDomainDto>;
  /** Which connection handles an email address (by domain). */
  discover(
    db: Db,
    input: { email: string; ip?: string | null },
  ): Promise<
    { sso: false } | { sso: true; connectionId: string; provider: SsoProvider; name: string; orgName: string }
  >;
  /** Builds the IdP authorization URL (code + PKCE S256 + state + nonce stored server-side, 10 min, single use). */
  startLogin(
    db: Db,
    input: { connectionId: string; locale?: 'en' | 'vi'; emailHint?: string; ip?: string | null },
  ): Promise<{ redirectUrl: string; browserBinding: string; expiresAt: string }>;
  /** Handles the IdP callback; creates a pre-MFA session pinned to the connection's org. */
  completeLogin(
    db: Db,
    input: {
      code?: string;
      state?: string;
      error?: string;
      browserBinding: string | null;
      ip?: string | null;
      userAgent?: string | null;
    },
  ): Promise<SsoLoginResult>;
}

export interface ScimConfigDto {
  enabled: boolean;
  /** SCIM base URL to paste into the identity provider. */
  baseUrl: string;
  tokenHint: string | null;
  createdAt: string | null;
  lastUsedAt: string | null;
  /** SCIM can be turned on once an SSO connection is enabled. */
  ssoReady: boolean;
}

export type DeepPartial<T> = { [K in keyof T]?: T[K] extends object ? DeepPartial<T[K]> : T[K] };

// ---------- Restore, spend cap (additive) ----------
export interface BackupEntryDto {
  name: string;
  type: 'file' | 'dir' | 'other';
  size: number;
  modifiedAt: string | null;
  /** Full path inside the backup, as on the machine. */
  path: string;
}

export interface RestoreTargetDto {
  hostId: string;
  name: string;
  status: 'registering' | 'online' | 'offline';
  freeRamMb: number;
  freeDiskGb: number;
  fits: boolean;
  /** The backup archive is stored on this server (restoring elsewhere needs shared backup storage). */
  holdsBackup: boolean;
}

export interface RestoreService {
  /** Lists one folder of a backup (the host agent reads the archive). Admins: any machine; machine owners: their own. */
  browseBackup(
    ctx: Ctx,
    machineId: string,
    backupId: string,
    path?: string,
  ): Promise<{ path: string; parent: string | null; entries: BackupEntryDto[] }>;
  /** Copies a file or folder from a backup into a new "Restored <date>" folder next to it (never overwrites). */
  restoreFile(
    ctx: Ctx,
    machineId: string,
    input: { backupId: string; path: string },
  ): Promise<{ jobId: string; batchId: string; folderName: string }>;
  /** Admins: replace the machine's disk in place (type the name), or create a copy on a server with room. */
  restoreMachine(
    ctx: Ctx,
    machineId: string,
    input:
      | { backupId: string; mode: 'in_place'; confirmName: string }
      | { backupId: string; mode: 'copy'; hostId: string; name?: string },
  ): Promise<{ jobId: string; batchId: string; machineId: string; name: string }>;
  /** Servers that could hold a restored copy of this machine (capacity check like provisioning). */
  restoreTargets(ctx: Ctx, machineId: string, backupId?: string): Promise<RestoreTargetDto[]>;
}

export interface CloudSpendDto {
  periodStart: string;
  periodEnd: string;
  /** Month (UTC) as YYYY-MM. */
  period: string;
  cloudBackupGb: number;
  failoverHours: number;
  /** Null until unit prices are configured (prices are placeholders in this release). */
  estimatedVnd: number | null;
  priced: boolean;
}

export interface CloudCapDto {
  cloudCapVnd: number | null;
  onCap: 'notify' | 'stop_new_backups';
  spend: CloudSpendDto;
  /** Share of the cap used (0–100+), null without a cap or without prices. */
  usedPct: number | null;
  /** New cloud backups are currently refused (onCap = stop_new_backups and the cap is reached). */
  blocking: boolean;
  /** Thresholds already emailed this month. */
  alertsSent: (50 | 80 | 100)[];
}

export interface BillingService {
  getCloudCap(ctx: Ctx): Promise<CloudCapDto>;
  setCloudCap(
    ctx: Ctx,
    input: { cloudCapVnd: number | null; onCap: 'notify' | 'stop_new_backups' },
  ): Promise<CloudCapDto>;
  /** Sends the 50/80/100 % owner emails (once per month each). Returns the thresholds sent now. */
  checkCloudCap(
    db: Db,
    orgId: string,
    now?: Date,
  ): Promise<{ sent: number[]; usedPct: number | null; blocking: boolean }>;
}
