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
export const platformEnum = pgEnum('platform', ['hyperv', 'proxmox', 'mock']);
export const hostStatusEnum = pgEnum('host_status', ['registering', 'online', 'offline']);
export const machineKindEnum = pgEnum('machine_kind', ['employee', 'shared', 'agent', 'physical']);
export const machineStatusEnum = pgEnum('machine_status', ['creating', 'running', 'stopped', 'error', 'deleting']);
export const backupModeEnum = pgEnum('backup_mode', ['cloud', 'local', 'none', 'na']);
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
]);
export const viewStatusEnum = pgEnum('view_status', ['pending', 'accepted', 'denied', 'ended', 'expired']);
export const actorTypeEnum = pgEnum('actor_type', ['user', 'agent', 'system', 'host']);
export const resultEnum = pgEnum('audit_result', ['ok', 'blocked', 'warn', 'failed']);

const ts = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });
const createdAt = () => ts('created_at').notNull().defaultNow();

/** Organisation (tenant). settings holds the policy document (see contracts.ts OrgPolicies). */
export const orgs = pgTable('orgs', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  slug: text('slug').notNull().unique(),
  plan: text('plan').notNull().default('standard'),
  locale: text('locale').notNull().default('vi'),
  timezone: text('timezone').notNull().default('Asia/Ho_Chi_Minh'),
  settings: jsonb('settings').notNull().default(sql`'{}'::jsonb`),
  createdAt: createdAt(),
  deletedAt: ts('deleted_at'),
});

/** Global identity. A user can belong to several orgs through memberships. */
export const users = pgTable('users', {
  id: text('id').primaryKey(),
  email: text('email').notNull().unique(),
  name: text('name').notNull(),
  locale: text('locale').notNull().default('vi'),
  isOperator: boolean('is_operator').notNull().default(false),
  createdAt: createdAt(),
});

export const memberships = pgTable(
  'memberships',
  {
    orgId: text('org_id').notNull().references(() => orgs.id, { onDelete: 'cascade' }),
    userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    role: roleEnum('role').notNull().default('member'),
    status: memberStatusEnum('status').notNull().default('active'),
    createdAt: createdAt(),
    lastSeenAt: ts('last_seen_at'),
  },
  (t) => [primaryKey({ columns: [t.orgId, t.userId] }), index('memberships_user_idx').on(t.userId)],
);

export const groups = pgTable(
  'groups',
  {
    id: text('id').primaryKey(),
    orgId: text('org_id').notNull().references(() => orgs.id, { onDelete: 'cascade' }),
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
    groupId: text('group_id').notNull().references(() => groups.id, { onDelete: 'cascade' }),
    userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  },
  (t) => [primaryKey({ columns: [t.groupId, t.userId] })],
);

export const invites = pgTable(
  'invites',
  {
    id: text('id').primaryKey(),
    orgId: text('org_id').notNull().references(() => orgs.id, { onDelete: 'cascade' }),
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
  (t) => [index('invites_org_idx').on(t.orgId)],
);

// ---------- Auth ----------
export const sessions = pgTable(
  'sessions',
  {
    id: text('id').primaryKey(), // sha256(token) hex
    userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    orgId: text('org_id'),
    mfaPassed: boolean('mfa_passed').notNull().default(false),
    ip: text('ip'),
    userAgent: text('user_agent'),
    createdAt: createdAt(),
    expiresAt: ts('expires_at').notNull(),
  },
  (t) => [index('sessions_user_idx').on(t.userId)],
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
  (t) => [index('email_codes_email_idx').on(t.email)],
);

export const totpSecrets = pgTable('totp_secrets', {
  userId: text('user_id').primaryKey().references(() => users.id, { onDelete: 'cascade' }),
  secret: text('secret').notNull(),
  confirmedAt: ts('confirmed_at'),
});

export const webauthnCredentials = pgTable(
  'webauthn_credentials',
  {
    id: text('id').primaryKey(), // credential id (base64url)
    userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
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
    userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    codeHash: text('code_hash').notNull(),
    usedAt: ts('used_at'),
  },
  (t) => [index('recovery_user_idx').on(t.userId)],
);

/** Outgoing email (dev + tests read it; production relays it via SMTP worker). */
export const outbox = pgTable('outbox', {
  id: text('id').primaryKey(),
  to: text('to').notNull(),
  subject: text('subject').notNull(),
  body: text('body').notNull(),
  meta: jsonb('meta').notNull().default(sql`'{}'::jsonb`),
  createdAt: createdAt(),
  sentAt: ts('sent_at'),
});

// ---------- Infrastructure ----------
export const registrationCodes = pgTable('registration_codes', {
  codeHash: text('code_hash').primaryKey(),
  orgId: text('org_id').notNull().references(() => orgs.id, { onDelete: 'cascade' }),
  createdBy: text('created_by'),
  expiresAt: ts('expires_at').notNull(),
  usedAt: ts('used_at'),
  createdAt: createdAt(),
});

export const hosts = pgTable(
  'hosts',
  {
    id: text('id').primaryKey(),
    orgId: text('org_id').notNull().references(() => orgs.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    location: text('location').notNull().default(''),
    platform: platformEnum('platform').notNull(),
    status: hostStatusEnum('status').notNull().default('registering'),
    os: text('os').notNull().default(''),
    cpuCores: integer('cpu_cores').notNull().default(0),
    ramMb: integer('ram_mb').notNull().default(0),
    diskGb: integer('disk_gb').notNull().default(0),
    diskUsedGb: integer('disk_used_gb').notNull().default(0),
    cpuPct: integer('cpu_pct').notNull().default(0),
    agentVersion: text('agent_version').notNull().default(''),
    ip: text('ip'),
    tokenHash: text('token_hash').notNull().unique(),
    lastSeenAt: ts('last_seen_at'),
    createdAt: createdAt(),
  },
  (t) => [index('hosts_org_idx').on(t.orgId), index('hosts_status_seen_idx').on(t.status, t.lastSeenAt)],
);

export const templates = pgTable(
  'templates',
  {
    id: text('id').primaryKey(),
    orgId: text('org_id').notNull().references(() => orgs.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    os: text('os').notNull(),
    apps: text('apps').notNull().default(''),
    forAgents: boolean('for_agents').notNull().default(false),
    sourceRef: text('source_ref').notNull().default(''), // driver-specific: proxmox vmid / hyper-v vhdx path
    createdAt: createdAt(),
  },
  (t) => [index('templates_org_idx').on(t.orgId)],
);

export const machines = pgTable(
  'machines',
  {
    id: text('id').primaryKey(),
    orgId: text('org_id').notNull().references(() => orgs.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    kind: machineKindEnum('kind').notNull(),
    hostId: text('host_id').references(() => hosts.id, { onDelete: 'set null' }),
    templateId: text('template_id'),
    ownerUserId: text('owner_user_id').references(() => users.id, { onDelete: 'set null' }),
    agentId: text('agent_id'),
    os: text('os').notNull().default(''),
    vcpu: integer('vcpu').notNull().default(2),
    ramMb: integer('ram_mb').notNull().default(4096),
    diskGb: integer('disk_gb').notNull().default(80),
    status: machineStatusEnum('status').notNull().default('creating'),
    backupMode: backupModeEnum('backup_mode').notNull().default('cloud'),
    externalRef: text('external_ref'), // hypervisor id
    location: text('location'), // physical machines
    lastBackupAt: ts('last_backup_at'),
    createdAt: createdAt(),
  },
  (t) => [
    index('machines_org_created_idx').on(t.orgId, t.createdAt, t.id),
    index('machines_owner_idx').on(t.ownerUserId),
    index('machines_host_idx').on(t.hostId),
  ],
);

export const machineAccess = pgTable(
  'machine_access',
  {
    machineId: text('machine_id').notNull().references(() => machines.id, { onDelete: 'cascade' }),
    userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  },
  (t) => [primaryKey({ columns: [t.machineId, t.userId] }), index('machine_access_user_idx').on(t.userId)],
);

export const aiAgents = pgTable(
  'ai_agents',
  {
    id: text('id').primaryKey(),
    orgId: text('org_id').notNull().references(() => orgs.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    slug: text('slug').notNull(),
    tool: text('tool').notNull(), // Claude, ChatGPT, Hermes, Claude Code, Codex, Other
    ownerUserId: text('owner_user_id').notNull().references(() => users.id),
    machineId: text('machine_id'),
    onEmployeeMachine: boolean('on_employee_machine').notNull().default(false),
    status: agentStatusEnum('status').notNull().default('active'),
    task: text('task').notNull().default(''),
    tokenHash: text('token_hash').notNull().unique(),
    scopes: jsonb('scopes').notNull().default(sql`'{}'::jsonb`), // AgentScopes
    createdAt: createdAt(),
  },
  (t) => [index('ai_agents_org_idx').on(t.orgId), uniqueIndex('ai_agents_org_slug_idx').on(t.orgId, t.slug)],
);

export const jobs = pgTable(
  'jobs',
  {
    id: text('id').primaryKey(),
    orgId: text('org_id').notNull().references(() => orgs.id, { onDelete: 'cascade' }),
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
    createdBy: text('created_by'),
    createdAt: createdAt(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [
    index('jobs_host_status_idx').on(t.hostId, t.status),
    index('jobs_org_created_idx').on(t.orgId, t.createdAt),
    index('jobs_batch_idx').on(t.batchId),
  ],
);

export const viewRequests = pgTable(
  'view_requests',
  {
    id: text('id').primaryKey(),
    orgId: text('org_id').notNull().references(() => orgs.id, { onDelete: 'cascade' }),
    machineId: text('machine_id').notNull().references(() => machines.id, { onDelete: 'cascade' }),
    requesterId: text('requester_id').notNull().references(() => users.id),
    mode: text('mode').notNull().default('view'), // 'view' | 'control'
    reason: text('reason').notNull().default(''),
    status: viewStatusEnum('status').notNull().default('pending'),
    createdAt: createdAt(),
    expiresAt: ts('expires_at').notNull(),
    decidedAt: ts('decided_at'),
  },
  (t) => [index('view_requests_machine_idx').on(t.machineId, t.status)],
);

export const backups = pgTable(
  'backups',
  {
    id: text('id').primaryKey(),
    orgId: text('org_id').notNull().references(() => orgs.id, { onDelete: 'cascade' }),
    machineId: text('machine_id').notNull().references(() => machines.id, { onDelete: 'cascade' }),
    startedAt: ts('started_at').notNull().defaultNow(),
    finishedAt: ts('finished_at'),
    sizeBytes: bigint('size_bytes', { mode: 'number' }).notNull().default(0),
    offsite: boolean('offsite').notNull().default(false),
    immutableUntil: ts('immutable_until'),
    status: text('status').notNull().default('running'), // running | ok | failed | verified
  },
  (t) => [index('backups_machine_idx').on(t.machineId, t.startedAt)],
);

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
  },
  (t) => [index('audit_org_at_idx').on(t.orgId, t.at), index('audit_org_actor_idx').on(t.orgId, t.actorType, t.at)],
);
