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
  };
  remote: { alwaysAsk: true; banner: true; audit: true; vendorSupportUntil: string | null };
  ai: { employeeAttach: boolean; maxPerMachine: 1 | 2 | 3; keepOn: boolean; blockWeb: true; recordDays: 0 | 30 };
  backup: {
    offsite: 'pc_cloud' | 's3';
    s3?: { endpoint: string; bucket: string; accessKeyId: string; objectLock: boolean };
    schedule: 'daily_2300' | 'twice_daily';
    keepDaily: number;
    keepWeekly: number;
    keepMonthly: number;
    immutableDays: 30 | 90;
    autoFailover: boolean;
    keyFingerprint: string;
  };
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
  attention: { kind: 'disk' | 'backup' | 'invite' | 'host_offline'; severity: 'warn' | 'info' | 'error'; targetId: string; data: Record<string, string | number> }[];
  activeAgents: AgentDto[];
  recentAudit: AuditDto[];
  setup: { hostConnected: boolean; templateCreated: boolean; memberInvited: boolean; agentAdded: boolean; backupOffsite: boolean; ssoConnected: boolean };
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
  token: string; // encrypted guacamole-lite token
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
  verifyEmailCode(db: Db, input: { email: string; code: string; name?: string; ip?: string; userAgent?: string }): Promise<{ sessionToken: string; userId: string; isNew: boolean; needsMfaSetup: boolean }>;
  beginTotpSetup(db: Db, userId: string): Promise<{ secret: string; otpauthUrl: string }>;
  confirmTotp(db: Db, sessionToken: string, code: string): Promise<{ recoveryCodes: string[] }>;
  verifyTotp(db: Db, sessionToken: string, code: string): Promise<{ ok: true }>;
  useRecoveryCode(db: Db, sessionToken: string, code: string): Promise<{ ok: true }>;
  passkeyRegistrationOptions(db: Db, userId: string, rpId: string, origin: string): Promise<unknown>;
  passkeyRegistrationVerify(db: Db, sessionToken: string, response: unknown, rpId: string, origin: string): Promise<{ ok: true; recoveryCodes: string[] }>;
  passkeyAuthOptions(db: Db, email: string, rpId: string): Promise<unknown>;
  passkeyAuthVerify(db: Db, email: string, response: unknown, rpId: string, origin: string, meta: { ip?: string; userAgent?: string }): Promise<{ sessionToken: string; userId: string }>;
  /** Resolves a session cookie. Returns null when missing/expired. */
  getSession(db: Db, sessionToken: string): Promise<{ userId: string; orgId: string | null; mfaPassed: boolean; expiresAt: Date } | null>;
  switchOrg(db: Db, sessionToken: string, orgId: string): Promise<void>;
  logout(db: Db, sessionToken: string): Promise<void>;
  /** Builds a Ctx for the session's current org (throws UNAUTHENTICATED / MFA_REQUIRED / FORBIDDEN). */
  ctxFromSession(db: Db, sessionToken: string, ip?: string | null): Promise<Ctx>;
}

export interface OrgService {
  createOrg(db: Db, input: { ownerUserId: string; name: string; slug: string; locale?: 'en' | 'vi' }): Promise<OrgDto>;
  getOrg(ctx: Ctx): Promise<OrgDto>;
  updateOrg(ctx: Ctx, patch: Partial<Pick<OrgDto, 'name' | 'slug' | 'locale' | 'timezone'>>): Promise<OrgDto>;
  updatePolicies(ctx: Ctx, patch: DeepPartial<OrgPolicies>): Promise<OrgPolicies>;
  listMyOrgs(db: Db, userId: string): Promise<{ id: string; name: string; slug: string; role: Role }[]>;
  overview(ctx: Ctx): Promise<OverviewDto>;
  usage(ctx: Ctx): Promise<UsageDto>;
  deleteOrg(ctx: Ctx, confirmName: string): Promise<void>;
}

export interface MemberService {
  listMembers(ctx: Ctx, q: ListQuery & { role?: Role | 'admin_any'; status?: 'invited' | 'active' | 'suspended' }): Promise<Page<MemberDto>>;
  getMember(ctx: Ctx, userId: string): Promise<MemberDto>;
  invite(ctx: Ctx, input: { emails: string[]; role: Role; groupId?: string | null; provisionMachine?: boolean }): Promise<{ invited: number; skipped: string[] }>;
  acceptInvite(db: Db, input: { token: string; userId: string }): Promise<{ orgId: string }>;
  resendInvite(ctx: Ctx, email: string): Promise<void>;
  updateMember(ctx: Ctx, userId: string, patch: { role?: Role; groupIds?: string[] }): Promise<MemberDto>;
  /** Offboarding: suspend + end sessions + reassign machine/agents. Reversible for 30 days via reactivate. */
  offboard(ctx: Ctx, userId: string, input: { machine: 'transfer' | 'keep_off' | 'delete_30d'; transferTo?: string; agentsTo?: string | null }): Promise<void>;
  reactivate(ctx: Ctx, userId: string): Promise<void>;
  listGroups(ctx: Ctx): Promise<GroupDto[]>;
  createGroup(ctx: Ctx, input: { name: string; templateId?: string | null; autoProvision?: boolean }): Promise<GroupDto>;
}

export interface HostService {
  createRegistrationCode(ctx: Ctx): Promise<{ code: string; expiresAt: string }>; // e.g. PCR-7F3K-92QD-LM8X, 24h, single use
  /** Called by gateway when a host agent registers with a code. Returns the long-lived host token (shown once). */
  registerHost(db: Db, input: { code: string; name: string; platform: 'hyperv' | 'proxmox' | 'mock'; os: string; cpuCores: number; ramMb: number; diskGb: number; agentVersion: string; ip?: string }): Promise<{ hostId: string; orgId: string; token: string }>;
  authenticateHost(db: Db, token: string): Promise<{ hostId: string; orgId: string } | null>;
  /** Batched heartbeat write (gateway coalesces). */
  recordHeartbeats(db: Db, beats: { hostId: string; cpuPct: number; diskUsedGb: number; at: Date; vms?: { externalRef: string; status: 'running' | 'stopped' }[] }[]): Promise<void>;
  markStaleHostsOffline(db: Db, olderThanMs: number): Promise<{ hostId: string; orgId: string }[]>;
  listHosts(ctx: Ctx, q?: ListQuery): Promise<Page<HostDto>>;
  getHost(ctx: Ctx, hostId: string): Promise<HostDto>;
  updateHost(ctx: Ctx, hostId: string, patch: { name?: string; location?: string }): Promise<HostDto>;
  removeHost(ctx: Ctx, hostId: string): Promise<void>; // refuses while machines exist
}

export interface MachineService {
  listMachines(ctx: Ctx, q: ListQuery & { kind?: MachineKind; status?: MachineStatus; hostId?: string; mine?: boolean }): Promise<Page<MachineDto> & { counts: Record<MachineKind | 'all', number> }>;
  getMachine(ctx: Ctx, machineId: string): Promise<MachineDto>;
  /** Provision one or many machines (group). Validates host capacity. Creates jobs (create_vm) in one batch. */
  provision(ctx: Ctx, input: {
    target: { type: 'user'; userId: string } | { type: 'group'; groupId: string } | { type: 'shared'; name: string; userIds: string[] } | { type: 'agent'; agentId?: string; name?: string };
    templateId: string;
    size: 'small' | 'medium' | 'large'; // 2/4GB/80, 4/8GB/120, 8/16GB/200
    hostId: string;
  }): Promise<{ batchId: string; machineIds: string[]; jobIds: string[] }>;
  /** Physical PC self-registration by an employee (policy session.selfAddPhysical). */
  addPhysical(ctx: Ctx, input: { name: string; hostname: string; os: string; cpu: string; ramMb: number }): Promise<MachineDto>;
  power(ctx: Ctx, machineIds: string[], action: 'start' | 'stop' | 'restart'): Promise<{ jobIds: string[] }>;
  resize(ctx: Ctx, machineId: string, size: 'small' | 'medium' | 'medium_plus' | 'large'): Promise<{ jobId: string }>;
  rename(ctx: Ctx, machineId: string, name: string): Promise<MachineDto>;
  remove(ctx: Ctx, machineId: string, confirmName: string): Promise<{ jobId: string | null }>;
  setAccess(ctx: Ctx, machineId: string, userIds: string[]): Promise<void>; // shared machines only
  listTemplates(ctx: Ctx): Promise<TemplateDto[]>;
  createTemplate(ctx: Ctx, input: { name: string; os: string; apps: string; forAgents: boolean; sourceRef: string }): Promise<TemplateDto>;
  /** Desktop access. Owner/shared user → 'use'. Admin/support on employee machine → requires accepted view request. Agent/shared machines → admins can view directly. */
  grantDesktop(ctx: Ctx, machineId: string, opts?: { viewRequestId?: string }): Promise<DesktopGrant>;
  requestView(ctx: Ctx, machineId: string, input: { mode: 'view' | 'control'; reason: string }): Promise<ViewRequestDto>;
  decideView(ctx: Ctx, requestId: string, decision: 'accept' | 'deny'): Promise<ViewRequestDto>; // only the machine owner
  endView(ctx: Ctx, requestId: string): Promise<void>;
  listPendingViewRequestsForMe(ctx: Ctx): Promise<ViewRequestDto[]>;
  listJobs(ctx: Ctx, q: ListQuery & { batchId?: string; machineId?: string }): Promise<Page<JobDto>>;
  /** Gateway → core: host agent reports progress. */
  updateJobFromHost(db: Db, hostId: string, update: { jobId: string; status: JobDto['status']; progress: number; step: string; error?: string; result?: Record<string, unknown> }): Promise<void>;
  claimJobsForHost(db: Db, hostId: string, limit: number): Promise<{ id: string; type: string; machineId: string | null; payload: Record<string, unknown> }[]>;
  listBackups(ctx: Ctx, machineId: string): Promise<{ id: string; startedAt: string; sizeBytes: number; offsite: boolean; status: string }[]>;
  backupNow(ctx: Ctx, machineIds?: string[]): Promise<{ jobIds: string[] }>;
  backupStatus(ctx: Ctx): Promise<{ rule32110: { copies: boolean; media: boolean; offsite: { ok: boolean; missing: { id: string; name: string }[] }; immutable: boolean; restoreTest: { ok: boolean; at: string | null } }; lastRunAt: string | null; offsiteGb: number; perMachine: { id: string; name: string; lastAt: string | null; sizeBytes: number; offsite: boolean; status: string }[] }>;
  enableOffsite(ctx: Ctx, machineIds: string[]): Promise<void>;
}

export interface AgentService {
  listAgents(ctx: Ctx, q: ListQuery & { status?: 'active' | 'not_active'; onEmployeeMachine?: boolean }): Promise<Page<AgentDto>>;
  getAgent(ctx: Ctx, agentId: string): Promise<AgentDto>;
  /** Returns the MCP token once. */
  createAgent(ctx: Ctx, input: { name: string; tool: string; ownerUserId: string; placement: 'new_machine' | 'connect_only' | 'employee_machine'; machineId?: string; hostId?: string; templateId?: string; scopes?: Partial<AgentScopes> }): Promise<{ agent: AgentDto; token: string }>;
  updateScopes(ctx: Ctx, agentId: string, scopes: Partial<AgentScopes>): Promise<AgentDto>;
  setStatus(ctx: Ctx, agentId: string, status: 'active' | 'paused' | 'stopped'): Promise<AgentDto>;
  stopAll(ctx: Ctx): Promise<{ stopped: number }>;
  resumeAll(ctx: Ctx): Promise<{ resumed: number }>;
  rotateToken(ctx: Ctx, agentId: string): Promise<{ token: string }>;
  authenticateAgent(db: Db, token: string): Promise<{ agentId: string; orgId: string; status: string; scopes: AgentScopes; machineId: string | null; label: string } | null>;
  /** Scope check used by the MCP gateway before forwarding a tool call. Writes an audit event (ok/blocked). */
  authorizeAction(ctx: Ctx, action: { tool: string; path?: string; url?: string; app?: string }): Promise<{ allowed: boolean; reason?: string }>;
}

export interface AuditService {
  record(ctx: Ctx, e: { action: string; targetType?: string; targetId?: string; targetLabel?: string; result?: AuditDto['result']; meta?: Record<string, unknown> }): Promise<void>;
  list(ctx: Ctx, q: ListQuery & { actorType?: 'user' | 'agent' | 'system'; since?: string; targetId?: string }): Promise<Page<AuditDto>>;
  exportCsv(ctx: Ctx, q: { since?: string }): Promise<string>;
}

export interface OperatorService {
  platformStats(ctx: Ctx): Promise<{ orgs: number; users: number; agents: number; hosts: number; hostsOffline: number; machines: number }>;
  listOrgs(ctx: Ctx, q: ListQuery & { filter?: 'issue' | 'old_agent' | 'trial' }): Promise<Page<{ id: string; name: string; slug: string; plan: string; users: number; agents: number; hosts: number; hostsOffline: number; agentVersion: string; createdAt: string }>>;
}

export type DeepPartial<T> = { [K in keyof T]?: T[K] extends object ? DeepPartial<T[K]> : T[K] };
