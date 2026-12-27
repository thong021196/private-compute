/**
 * Database schema (PostgreSQL 16, Drizzle ORM).
 * Every tenant-scoped table carries org_id and every query MUST filter by it.
 * IDs are prefixed random strings (see ids.ts), e.g. org_x7k2..., mch_9f3a...
 */
import { sql } from 'drizzle-orm';
import {
  bigint,
  bigserial,
  boolean,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
} from 'drizzle-orm/pg-core';

export const roleEnum = pgEnum('role', ['owner', 'admin', 'support', 'member']);
export const memberStatusEnum = pgEnum('member_status', ['active', 'invited', 'suspended']);
export const platformEnum = pgEnum('platform', ['hyperv', 'proxmox', 'mock', 'pc', 'incus']);
export const hostStatusEnum = pgEnum('host_status', ['registering', 'online', 'offline']);
export const machineKindEnum = pgEnum('machine_kind', ['employee', 'shared', 'agent', 'physical']);
export const machineStatusEnum = pgEnum('machine_status', ['creating', 'running', 'stopped', 'error', 'deleting']);
export const backupModeEnum = pgEnum('backup_mode', ['local', 'none', 'na']);
export const agentStatusEnum = pgEnum('agent_status', ['active', 'paused', 'stopped', 'resting']);
export const jobStatusEnum = pgEnum('job_status', ['queued', 'running', 'succeeded', 'failed', 'cancelled']);
export const jobTypeEnum = pgEnum('job_type', [
  'create_vm',
  'start',
  'stop',
  'restart',
  'resize',
  'delete',
  'backup',
  'restore',
  'agent_action',
  'restore_file',
  'restore_vm',
]);
export const viewStatusEnum = pgEnum('view_status', ['pending', 'accepted', 'denied', 'ended', 'expired']);
export const actorTypeEnum = pgEnum('actor_type', ['user', 'agent', 'system', 'host']);
export const resultEnum = pgEnum('audit_result', ['ok', 'blocked', 'warn', 'failed']);

const ts = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });
const createdAt = () => ts('created_at').notNull().defaultNow();

/** Organisation (tenant). settings holds the policy document (see contracts.ts OrgPolicies). */
export const orgs = pgTable(
  'orgs',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    slug: text('slug').notNull().unique(),
    plan: text('plan').notNull().default('standard'),
    locale: text('locale').notNull().default('vi'),
    timezone: text('timezone').notNull().default('Asia/Ho_Chi_Minh'),
    settings: jsonb('settings').notNull().default(sql`'{}'::jsonb`),
    createdAt: createdAt(),
    deletedAt: ts('deleted_at'),
    /** Set by agents.stopAll (org-wide emergency stop); cleared by resumeAll / individual resume. */
    agentsHaltedAt: ts('agents_halted_at'),
    /** Diacritic-folded search text (pc_fold, see migration 0000). */
    search: text('search').generatedAlwaysAs(sql`pc_fold(name || ' ' || slug)`),
  },
  (t) => [
    index('orgs_created_idx').on(t.createdAt, t.id),
    index('orgs_search_trgm_idx').using('gin', t.search.op('gin_trgm_ops')),
  ],
);

/** Global identity. A user can belong to several orgs through memberships. */
export const users = pgTable(
  'users',
  {
    id: text('id').primaryKey(),
    email: text('email').notNull().unique(),
    name: text('name').notNull(),
    locale: text('locale').notNull().default('vi'),
    isOperator: boolean('is_operator').notNull().default(false),
    createdAt: createdAt(),
    search: text('search').generatedAlwaysAs(sql`pc_fold(name || ' ' || email)`),
  },
  (t) => [index('users_search_trgm_idx').using('gin', t.search.op('gin_trgm_ops'))],
);

export const memberships = pgTable(
  'memberships',
  {
    orgId: text('org_id')
      .notNull()
      .references(() => orgs.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    role: roleEnum('role').notNull().default('member'),
    status: memberStatusEnum('status').notNull().default('active'),
    createdAt: createdAt(),
    lastSeenAt: ts('last_seen_at'),
    /** Offboarding (reversible for 30 days via members.reactivate). */
    offboardedAt: ts('offboarded_at'),
    offboard: jsonb('offboard').notNull().default(sql`'{}'::jsonb`),
    /** Directory sync: SCIM externalId and who created the membership ('scim' | 'sso_jit' | null). */
    scimExternalId: text('scim_external_id'),
    provisionedBy: text('provisioned_by'),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.userId] }),
    index('memberships_user_idx').on(t.userId),
    index('memberships_org_created_idx').on(t.orgId, t.createdAt, t.userId),
  ],
);

export const groups = pgTable(
  'groups',
  {
    id: text('id').primaryKey(),
    orgId: text('org_id')
      .notNull()
      .references(() => orgs.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    templateId: text('template_id'),
    autoProvision: boolean('auto_provision').notNull().default(false),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex('groups_org_name_idx').on(t.orgId, t.name)],
);

export const groupMembers = pgTable(
  'group_members',
  {
    groupId: text('group_id')
      .notNull()
      .references(() => groups.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
  },
  (t) => [primaryKey({ columns: [t.groupId, t.userId] }), index('group_members_user_idx').on(t.userId)],
);

export const invites = pgTable(
  'invites',
  {
    id: text('id').primaryKey(),
    orgId: text('org_id')
      .notNull()
      .references(() => orgs.id, { onDelete: 'cascade' }),
    email: text('email').notNull(),
    role: roleEnum('role').notNull().default('member'),
    groupId: text('group_id'),
    provisionMachine: boolean('provision_machine').notNull().default(true),
    tokenHash: text('token_hash').notNull().unique(),
    invitedBy: text('invited_by'),
    expiresAt: ts('expires_at').notNull(),
    acceptedAt: ts('accepted_at'),
    createdAt: createdAt(),
  },
  (t) => [index('invites_org_idx').on(t.orgId, t.email)],
);

// ---------- Auth ----------
export const sessions = pgTable(
  'sessions',
  {
    id: text('id').primaryKey(), // sha256(token) hex
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    orgId: text('org_id'),
    mfaPassed: boolean('mfa_passed').notNull().default(false),
    ip: text('ip'),
    userAgent: text('user_agent'),
    createdAt: createdAt(),
    expiresAt: ts('expires_at').notNull(),
    /** How the first factor was proven: 'email' | 'passkey' | 'sso'. */
    authMethod: text('auth_method').notNull().default('email'),
    /** SSO sessions stay inside the connection's organisation (switchOrg refuses others). */
    pinnedOrgId: text('pinned_org_id'),
    /** Set on privilege change (role change); the next API request rotates the session id. */
    rotateRequired: boolean('rotate_required').notNull().default(false),
  },
  (t) => [index('sessions_user_idx').on(t.userId), index('sessions_expires_idx').on(t.expiresAt)],
);

export const emailCodes = pgTable(
  'email_codes',
  {
    id: text('id').primaryKey(),
    email: text('email').notNull(),
    codeHash: text('code_hash').notNull(),
    purpose: text('purpose').notNull(), // 'signup' | 'login'
    attempts: integer('attempts').notNull().default(0),
    expiresAt: ts('expires_at').notNull(),
    consumedAt: ts('consumed_at'),
    createdAt: createdAt(),
  },
  (t) => [index('email_codes_email_idx').on(t.email, t.createdAt)],
);

export const totpSecrets = pgTable('totp_secrets', {
  userId: text('user_id')
    .primaryKey()
    .references(() => users.id, { onDelete: 'cascade' }),
  secret: text('secret').notNull(),
  confirmedAt: ts('confirmed_at'),
  /** Last accepted RFC 6238 time step (replay protection). */
  lastStep: bigint('last_step', { mode: 'number' }).notNull().default(0),
});

/** Server-side WebAuthn challenges (5 min expiry, single use). */
export const webauthnChallenges = pgTable(
  'webauthn_challenges',
  {
    id: text('id').primaryKey(),
    kind: text('kind').notNull(), // 'register' | 'login'
    userId: text('user_id'),
    email: text('email'),
    challenge: text('challenge').notNull(),
    expiresAt: ts('expires_at').notNull(),
    createdAt: createdAt(),
  },
  (t) => [index('webauthn_challenges_user_idx').on(t.userId), index('webauthn_challenges_email_idx').on(t.email)],
);

/** Fixed-window counters for rate limiting (auth attempts, code requests, registrations). */
export const rateLimits = pgTable('rate_limits', {
  key: text('key').primaryKey(),
  windowStart: ts('window_start').notNull().defaultNow(),
  count: integer('count').notNull().default(0),
});

export const webauthnCredentials = pgTable(
  'webauthn_credentials',
  {
    id: text('id').primaryKey(), // credential id (base64url)
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    publicKey: text('public_key').notNull(), // base64url
    counter: integer('counter').notNull().default(0),
    transports: jsonb('transports').notNull().default(sql`'[]'::jsonb`),
    name: text('name').notNull().default('Passkey'),
    createdAt: createdAt(),
  },
  (t) => [index('webauthn_user_idx').on(t.userId)],
);

export const recoveryCodes = pgTable(
  'recovery_codes',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    codeHash: text('code_hash').notNull(),
    usedAt: ts('used_at'),
  },
  (t) => [index('recovery_user_idx').on(t.userId)],
);

/** Outgoing email (dev + tests read it; production relays it via the SMTP worker `deliverOutbox`). */
export const outbox = pgTable(
  'outbox',
  {
    id: text('id').primaryKey(),
    to: text('to').notNull(),
    subject: text('subject').notNull(),
    body: text('body').notNull(),
    meta: jsonb('meta').notNull().default(sql`'{}'::jsonb`),
    createdAt: createdAt(),
    sentAt: ts('sent_at'),
    /** HTML alternative (plain text `body` is always sent too). */
    html: text('html'),
    attempts: integer('attempts').notNull().default(0),
    nextAttemptAt: ts('next_attempt_at').notNull().defaultNow(),
    lastError: text('last_error'),
    /** Dead letter: permanent SMTP failure or too many attempts. */
    failedAt: ts('failed_at'),
  },
  (t) => [index('outbox_pending_idx').on(t.nextAttemptAt).where(sql`sent_at is null and failed_at is null`)],
);

// ---------- Security & identity ----------
/** Per-org OpenID Connect connections (Google Workspace, Microsoft Entra ID, generic OIDC). */
export const ssoConnections = pgTable(
  'sso_connections',
  {
    id: text('id').primaryKey(),
    orgId: text('org_id')
      .notNull()
      .references(() => orgs.id, { onDelete: 'cascade' }),
    provider: text('provider').notNull(), // 'google' | 'microsoft' | 'oidc'
    name: text('name').notNull().default(''),
    issuer: text('issuer').notNull(),
    clientId: text('client_id').notNull(),
    /** AES-256-GCM envelope (lib/secret-box), AAD = connection id. Never returned. */
    clientSecretEnc: text('client_secret_enc').notNull(),
    tenantId: text('tenant_id'),
    allowedDomains: text('allowed_domains').array().notNull().default(sql`'{}'::text[]`),
    enabled: boolean('enabled').notNull().default(false),
    jitProvision: boolean('jit_provision').notNull().default(false),
    createdBy: text('created_by'),
    createdAt: createdAt(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
    lastTestedAt: ts('last_tested_at'),
    lastTestOk: boolean('last_test_ok'),
    lastLoginAt: ts('last_login_at'),
  },
  (t) => [
    index('sso_connections_org_idx').on(t.orgId),
    index('sso_connections_domains_idx').using('gin', t.allowedDomains),
  ],
);

/** Email-domain claims per org. DNS TXT verification proves control (one org per verified domain). */
export const ssoDomains = pgTable(
  'sso_domains',
  {
    orgId: text('org_id')
      .notNull()
      .references(() => orgs.id, { onDelete: 'cascade' }),
    domain: text('domain').notNull(),
    token: text('token').notNull(),
    verifiedAt: ts('verified_at'),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.domain] }),
    uniqueIndex('sso_domains_verified_idx').on(t.domain).where(sql`verified_at is not null`),
  ],
);

/** OIDC login transactions: state (hashed), nonce (hashed), PKCE verifier (encrypted). 10 min, single use. */
export const ssoStates = pgTable(
  'sso_states',
  {
    id: text('id').primaryKey(), // sha256(state)
    connectionId: text('connection_id')
      .notNull()
      .references(() => ssoConnections.id, { onDelete: 'cascade' }),
    orgId: text('org_id').notNull(),
    nonceHash: text('nonce_hash').notNull(),
    codeVerifierEnc: text('code_verifier_enc').notNull(),
    browserHash: text('browser_hash').notNull(),
    locale: text('locale').notNull().default('vi'),
    emailHint: text('email_hint'),
    createdAt: createdAt(),
    expiresAt: ts('expires_at').notNull(),
  },
  (t) => [index('sso_states_expires_idx').on(t.expiresAt)],
);

/** One SCIM bearer token per org (sha256 stored, shown once). */
export const scimTokens = pgTable('scim_tokens', {
  orgId: text('org_id')
    .primaryKey()
    .references(() => orgs.id, { onDelete: 'cascade' }),
  tokenHash: text('token_hash').notNull().unique(),
  tokenHint: text('token_hint').notNull().default(''),
  createdBy: text('created_by'),
  createdAt: createdAt(),
  lastUsedAt: ts('last_used_at'),
});

// ---------- Infrastructure ----------
export const registrationCodes = pgTable('registration_codes', {
  codeHash: text('code_hash').primaryKey(),
  orgId: text('org_id')
    .notNull()
    .references(() => orgs.id, { onDelete: 'cascade' }),
  createdBy: text('created_by'),
  /** 'server' connects a hypervisor; 'pc' connects one office PC (Windows installer). */
  kind: text('kind').notNull().default('server'),
  /** kind 'pc': the person who will use the computer (null → an admin assigns it later). */
  ownerUserId: text('owner_user_id').references(() => users.id, { onDelete: 'cascade' }),
  /** kind 'pc': the machine created when the code was used, so the wizard that made the code can follow it. */
  machineId: text('machine_id'),
  expiresAt: ts('expires_at').notNull(),
  usedAt: ts('used_at'),
  createdAt: createdAt(),
});

export const hosts = pgTable(
  'hosts',
  {
    id: text('id').primaryKey(),
    orgId: text('org_id')
      .notNull()
      .references(() => orgs.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    location: text('location').notNull().default(''),
    platform: platformEnum('platform').notNull(),
    /** 'server' runs virtual computers; 'pc' is the agent on one office PC (hidden from the Servers pages). */
    kind: text('kind').notNull().default('server'),
    status: hostStatusEnum('status').notNull().default('registering'),
    os: text('os').notNull().default(''),
    cpuCores: integer('cpu_cores').notNull().default(0),
    ramMb: integer('ram_mb').notNull().default(0),
    diskGb: integer('disk_gb').notNull().default(0),
    diskUsedGb: integer('disk_used_gb').notNull().default(0),
    cpuPct: integer('cpu_pct').notNull().default(0),
    agentVersion: text('agent_version').notNull().default(''),
    ip: text('ip'),
    /** With several gateways: the address of the one this server's agent is connected to. */
    gatewayUrl: text('gateway_url'),
    tokenHash: text('token_hash').notNull().unique(),
    lastSeenAt: ts('last_seen_at'),
    createdAt: createdAt(),
    search: text('search').generatedAlwaysAs(sql`pc_fold(name || ' ' || location)`),
  },
  (t) => [
    index('hosts_org_idx').on(t.orgId, t.createdAt, t.id),
    // Status only (not last_seen_at) so 2-second heartbeat batches stay HOT updates; the sweeper scans few rows.
    index('hosts_status_idx').on(t.status),
  ],
);

/** What new computers can be made from. A template that several servers have under one name is one template. */
export const templates = pgTable(
  'templates',
  {
    id: text('id').primaryKey(),
    orgId: text('org_id')
      .notNull()
      .references(() => orgs.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    os: text('os').notNull(),
    apps: text('apps').notNull().default(''),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex('templates_org_name_os_idx').on(t.orgId, t.name, t.os)],
);

/** Which server has which template, as that server's agent reported it. */
export const hostTemplates = pgTable(
  'host_templates',
  {
    hostId: text('host_id')
      .notNull()
      .references(() => hosts.id, { onDelete: 'cascade' }),
    templateId: text('template_id')
      .notNull()
      .references(() => templates.id, { onDelete: 'cascade' }),
    sourceRef: text('source_ref').notNull(), // Proxmox: VM number, Hyper-V: path of the disk
  },
  (t) => [primaryKey({ columns: [t.hostId, t.sourceRef] }), index('host_templates_template_idx').on(t.templateId)],
);

export const machines = pgTable(
  'machines',
  {
    id: text('id').primaryKey(),
    orgId: text('org_id')
      .notNull()
      .references(() => orgs.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    kind: machineKindEnum('kind').notNull(),
    hostId: text('host_id').references(() => hosts.id, { onDelete: 'set null' }),
    templateId: text('template_id'),
    /** Encrypted. The gateway signs people in to a computer it created, so nobody has to know this password. */
    guestPassword: text('guest_password'),
    ownerUserId: text('owner_user_id').references(() => users.id, { onDelete: 'set null' }),
    agentId: text('agent_id'),
    os: text('os').notNull().default(''),
    vcpu: integer('vcpu').notNull().default(2),
    ramMb: integer('ram_mb').notNull().default(4096),
    diskGb: integer('disk_gb').notNull().default(80),
    status: machineStatusEnum('status').notNull().default('creating'),
    backupMode: backupModeEnum('backup_mode').notNull().default('local'),
    externalRef: text('external_ref'), // hypervisor id
    location: text('location'), // physical machines
    lastBackupAt: ts('last_backup_at'),
    createdAt: createdAt(),
    /** Driver/physical details, e.g. { hostname, cpu } for physical PCs. */
    meta: jsonb('meta').notNull().default(sql`'{}'::jsonb`),
    /** Scheduled deletion after offboarding (delete_30d). Cleared by reactivate. */
    deleteAfter: ts('delete_after'),
    search: text('search').generatedAlwaysAs(sql`pc_fold(name)`),
  },
  (t) => [
    index('machines_org_created_idx').on(t.orgId, t.createdAt, t.id),
    index('machines_owner_idx').on(t.ownerUserId),
    index('machines_host_idx').on(t.hostId, t.status),
    index('machines_host_ref_idx').on(t.hostId, t.externalRef),
  ],
);

export const machineAccess = pgTable(
  'machine_access',
  {
    machineId: text('machine_id')
      .notNull()
      .references(() => machines.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
  },
  (t) => [primaryKey({ columns: [t.machineId, t.userId] }), index('machine_access_user_idx').on(t.userId)],
);

export const aiAgents = pgTable(
  'ai_agents',
  {
    id: text('id').primaryKey(),
    orgId: text('org_id')
      .notNull()
      .references(() => orgs.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    slug: text('slug').notNull(),
    tool: text('tool').notNull(), // Claude, ChatGPT, Hermes, Claude Code, Codex, Other
    ownerUserId: text('owner_user_id')
      .notNull()
      .references(() => users.id),
    machineId: text('machine_id'),
    onEmployeeMachine: boolean('on_employee_machine').notNull().default(false),
    status: agentStatusEnum('status').notNull().default('active'),
    task: text('task').notNull().default(''),
    tokenHash: text('token_hash').notNull().unique(),
    scopes: jsonb('scopes').notNull().default(sql`'{}'::jsonb`), // AgentScopes
    createdAt: createdAt(),
    tokenCreatedAt: ts('token_created_at').notNull().defaultNow(),
    /** Status before an org-wide stop (restored by resumeAll). */
    preStopStatus: agentStatusEnum('pre_stop_status'),
    search: text('search').generatedAlwaysAs(sql`pc_fold(name || ' ' || slug || ' ' || task)`),
  },
  (t) => [
    index('ai_agents_org_idx').on(t.orgId, t.createdAt, t.id),
    uniqueIndex('ai_agents_org_slug_idx').on(t.orgId, t.slug),
    index('ai_agents_machine_idx').on(t.machineId),
    index('ai_agents_owner_idx').on(t.ownerUserId),
  ],
);

export const jobs = pgTable(
  'jobs',
  {
    id: text('id').primaryKey(),
    orgId: text('org_id')
      .notNull()
      .references(() => orgs.id, { onDelete: 'cascade' }),
    hostId: text('host_id'),
    machineId: text('machine_id'),
    batchId: text('batch_id'), // bulk operations
    type: jobTypeEnum('type').notNull(),
    payload: jsonb('payload').notNull().default(sql`'{}'::jsonb`),
    status: jobStatusEnum('status').notNull().default('queued'),
    progress: integer('progress').notNull().default(0),
    step: text('step').notNull().default(''),
    result: jsonb('result'),
    error: text('error'),
    /** Stable failure reason reported by the host agent / gateway (JOB_ERROR_CODES); null when none. */
    errorCode: text('error_code'),
    createdBy: text('created_by'),
    createdAt: createdAt(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [
    index('jobs_host_status_idx').on(t.hostId, t.status),
    index('jobs_queued_idx').on(t.hostId, t.createdAt).where(sql`status = 'queued'`),
    index('jobs_org_created_idx').on(t.orgId, t.createdAt, t.id),
    index('jobs_batch_idx').on(t.batchId),
    index('jobs_machine_idx').on(t.machineId),
  ],
);

export const viewRequests = pgTable(
  'view_requests',
  {
    id: text('id').primaryKey(),
    orgId: text('org_id')
      .notNull()
      .references(() => orgs.id, { onDelete: 'cascade' }),
    machineId: text('machine_id')
      .notNull()
      .references(() => machines.id, { onDelete: 'cascade' }),
    requesterId: text('requester_id')
      .notNull()
      .references(() => users.id),
    mode: text('mode').notNull().default('view'), // 'view' | 'control'
    reason: text('reason').notNull().default(''),
    status: viewStatusEnum('status').notNull().default('pending'),
    createdAt: createdAt(),
    expiresAt: ts('expires_at').notNull(),
    decidedAt: ts('decided_at'),
  },
  (t) => [
    index('view_requests_machine_idx').on(t.machineId, t.status),
    index('view_requests_org_idx').on(t.orgId, t.status),
  ],
);

export const backups = pgTable(
  'backups',
  {
    id: text('id').primaryKey(),
    orgId: text('org_id')
      .notNull()
      .references(() => orgs.id, { onDelete: 'cascade' }),
    machineId: text('machine_id')
      .notNull()
      .references(() => machines.id, { onDelete: 'cascade' }),
    startedAt: ts('started_at').notNull().defaultNow(),
    finishedAt: ts('finished_at'),
    sizeBytes: bigint('size_bytes', { mode: 'number' }).notNull().default(0),
    status: text('status').notNull().default('running'), // running | ok | failed
    /** Driver-specific archive reference reported by the host (Proxmox volid, Hyper-V export folder, mock://…). */
    location: text('location'),
  },
  (t) => [index('backups_machine_idx').on(t.machineId, t.startedAt)],
);

/** Scheduled backup runs already started (org + slot like 2026-12-18T23:00 in the org's timezone). */
export const backupRuns = pgTable(
  'backup_runs',
  {
    orgId: text('org_id')
      .notNull()
      .references(() => orgs.id, { onDelete: 'cascade' }),
    slot: text('slot').notNull(),
    createdAt: createdAt(),
    machines: integer('machines').notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.orgId, t.slot] })],
);

/** File backups of added computers: one encrypted restic repository each (services/computer-backup.ts). */
export const computerBackups = pgTable('computer_backups', {
  /** The machine's id. No foreign key: the copies outlive a removed computer by 30 days. */
  machineId: text('machine_id').primaryKey(),
  orgId: text('org_id').notNull(),
  /** Repository password, encrypted (lib/secret-box). */
  password: text('password').notNull(),
  usedBytes: bigint('used_bytes', { mode: 'number' }).notNull().default(0),
  tidiedAt: ts('tidied_at').notNull().defaultNow(),
  removedAt: ts('removed_at'),
});

/** Append-only. A trigger (migration 0001) rejects UPDATE and DELETE. */
export const auditEvents = pgTable(
  'audit_events',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    orgId: text('org_id'),
    at: ts('at').notNull().defaultNow(),
    actorType: actorTypeEnum('actor_type').notNull(),
    actorId: text('actor_id'),
    actorLabel: text('actor_label').notNull().default(''),
    action: text('action').notNull(), // dotted: machine.create, view.accept, agent.stop ...
    targetType: text('target_type'),
    targetId: text('target_id'),
    targetLabel: text('target_label').notNull().default(''),
    result: resultEnum('result').notNull().default('ok'),
    ip: text('ip'),
    meta: jsonb('meta').notNull().default(sql`'{}'::jsonb`),
    search: text('search').generatedAlwaysAs(sql`pc_fold(actor_label || ' ' || action || ' ' || target_label)`),
  },
  (t) => [
    index('audit_org_at_idx').on(t.orgId, t.at, t.id),
    index('audit_org_actor_idx').on(t.orgId, t.actorType, t.at),
    index('audit_org_actor_id_idx').on(t.orgId, t.actorId, t.at),
    index('audit_org_target_idx').on(t.orgId, t.targetId, t.at),
  ],
);
