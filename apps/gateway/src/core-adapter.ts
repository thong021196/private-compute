/**
 * CoreAdapter: the only surface the gateway uses to reach @pc/core. Production wires it to the
 * real services + PostgreSQL (createCoreAdapter); unit tests inject an in-memory fake.
 */

import type {
  AgentScopes,
  AgentService,
  AuditService,
  AuthService,
  ComputerBackups,
  Ctx,
  Db,
  HostService,
  MachineService,
} from '@pc/core';
import type { TemplateItem } from '@pc/protocol';
import type { OpenDesktop } from './desktop';

export interface HostAuth {
  hostId: string;
  orgId: string;
}

export interface AgentAuth {
  agentId: string;
  orgId: string;
  status: string;
  scopes: AgentScopes;
  machineId: string | null;
  label: string;
}

export interface ClaimedJob {
  id: string;
  type: string;
  machineId: string | null;
  payload: Record<string, unknown>;
}

export interface MachineLocation {
  hostId: string | null;
  externalRef: string | null;
  status: string;
}

export interface Beat {
  hostId: string;
  cpuPct: number;
  diskUsedGb: number;
  at: Date;
  vms?: { externalRef: string; status: 'running' | 'stopped' }[];
}

export interface JobUpdateInput {
  jobId: string;
  status: 'running' | 'succeeded' | 'failed';
  progress: number;
  step: string;
  error?: string;
  /** Stable failure reason (JOB_ERROR_CODES) reported by the host agent or set by the gateway. */
  errorCode?: string;
  result?: Record<string, unknown>;
}

export interface RegisterHostInput {
  code: string;
  name: string;
  platform: 'hyperv' | 'proxmox' | 'incus' | 'mock' | 'pc';
  os: string;
  cpuCores: number;
  ramMb: number;
  diskGb: number;
  agentVersion: string;
  ip?: string;
}

export interface CapacityInput {
  cpuCores: number;
  ramMb: number;
  diskGb: number;
  diskUsedGb: number;
  os?: string;
  agentVersion?: string;
}

/** nodemailer-compatible transport (core's createSmtpTransport or a test double). */
export interface MailTransport {
  sendMail(mail: {
    from: string;
    to: string;
    subject: string;
    text: string;
    html?: string;
    messageId: string;
    headers: Record<string, string>;
  }): Promise<unknown>;
}

export interface MailReport {
  claimed: number;
  sent: number;
  retried: number;
  failed: number;
}

export interface JobListener {
  close(): Promise<void>;
}

export interface CoreAdapter {
  registerHost(input: RegisterHostInput): Promise<{ hostId: string; orgId: string; token: string }>;
  authenticateHost(token: string): Promise<HostAuth | null>;
  recordHeartbeats(beats: Beat[]): Promise<void>;
  /** Host said hello: store its current hardware (core audits host.capacity_change when something changed). */
  updateCapacity(hostId: string, input: CapacityInput): Promise<{ changed: string[] }>;
  /** What the host can make new computers from. */
  syncTemplates(hostId: string, items: TemplateItem[]): Promise<void>;
  guestAccount(machineId: string): Promise<{ username: string; password: string } | null>;
  markStaleHostsOffline(olderThanMs: number): Promise<HostAuth[]>;
  /** Writes the `host.offline` audit event for a host the sweeper marked offline. */
  auditHostOffline(host: HostAuth): Promise<void>;
  claimJobsForHost(hostId: string, limit: number): Promise<ClaimedJob[]>;
  /** Subset of `hostIds` that currently have queued jobs (one query; used by the fallback poll). */
  hostsWithQueuedJobs(hostIds: string[]): Promise<string[]>;
  updateJobFromHost(hostId: string, update: JobUpdateInput): Promise<void>;
  /** Re-queues jobs stuck in `running` without progress for longer than `olderThanMs` (host lost mid-job). */
  requeueStaleJobs(olderThanMs: number): Promise<number>;
  /** Machines of offboarded members whose 30-day grace period is over → delete jobs. */
  purgeScheduledDeletions(): Promise<{ machineIds: string[] }>;
  /** Removes expired sessions, email codes, passkey challenges and rate-limit windows. */
  purgeExpired(): Promise<void>;
  /** Sends due outbox rows through the SMTP transport (claimed with SKIP LOCKED in core). */
  deliverOutbox(transport: MailTransport): Promise<MailReport>;
  /** Runs `fn` only if this process obtains the cluster-wide advisory lock `key`; returns whether it ran. */
  withAdvisoryLock(key: number, fn: () => Promise<void>): Promise<boolean>;
  authenticateAgent(token: string): Promise<AgentAuth | null>;
  authorizeAction(
    agent: AgentAuth,
    action: { tool: string; path?: string; url?: string },
    ip: string | null,
  ): Promise<{ allowed: boolean; reason?: string }>;
  /** Which gateway a server's agent is connected to (see peers.ts). */
  hostGateway(of: { hostId: string } | { agentId: string }): Promise<string | null>;
  setHostGateway(hostId: string, url: string): Promise<void>;
  clearHostGateway(hostId: string, url: string): Promise<void>;
  locateMachine(orgId: string, machineId: string): Promise<MachineLocation | null>;
  /** File backups of added computers (core's computer-backup.ts). Optional. */
  computerBackups?: ComputerBackups;
  /** Starts due nightly backups (policy backup.schedule, org timezone). Optional. */
  runBackupSchedule?(): Promise<{ started: number; jobs: number }>;
  /**
   * LISTEN pc_jobs + pc_desktop; `onNotify` receives the host id or null, `onDesktop` the rights-changed notice.
   * `onError` fires when the listener dies.
   */
  listenJobs(
    onNotify: (hostId: string | null) => void,
    onError: (err: Error) => void,
    onDesktop?: (payload: string) => void,
  ): Promise<JobListener>;
  /** Of these open desktops, the ids whose right to be open is gone (left the company, consent ended, …). */
  lostDesktops(open: OpenDesktop[]): Promise<string[]>;
  close(): Promise<void>;
}

export interface CoreServices {
  auth: AuthService;
  hosts: HostService;
  machines: MachineService;
  agents: AgentService;
  audit: AuditService;
  /** core's deliverOutbox(db, transport). */
  deliverOutbox: (db: Db, transport: MailTransport) => Promise<MailReport>;
  /** core's computerBackups(db), when the installation has storage for them. */
  computerBackups?: ComputerBackups;
  /** core's runScheduledBackups(db) (optional: older cores have no schedule). */
  runScheduledBackups?: (db: Db) => Promise<{ started: number; jobs: number }>;
}

export interface CoreAdapterOptions {
  /**
   * Write the host.offline audit event from the gateway. Core's markStaleHostsOffline already
   * audits it (default false); enable only for a core that does not.
   */
  auditHostOffline?: boolean;
  /** Close the pool on close() (true when the adapter owns the Db). */
  ownsDb?: boolean;
}

/** Advisory lock keys for gateway housekeeping (distinct from core's migration/test locks). */
export const MAINTENANCE_LOCK = 727274010;
export const MAIL_LOCK = 727274011;

export function createCoreAdapter(db: Db, svc: CoreServices, opts: CoreAdapterOptions = {}): CoreAdapter {
  const auditOffline = opts.auditHostOffline ?? false;
  return {
    registerHost: (input) => svc.hosts.registerHost(db, input),
    authenticateHost: (token) => svc.hosts.authenticateHost(db, token),
    recordHeartbeats: (beats) => svc.hosts.recordHeartbeats(db, beats),
    updateCapacity: (hostId, input) => svc.hosts.updateCapacity(db, hostId, input),
    syncTemplates: (hostId, items) => svc.hosts.syncTemplates(db, hostId, items),
    guestAccount: (machineId) => svc.machines.guestAccount(db, machineId),
    markStaleHostsOffline: (ms) => svc.hosts.markStaleHostsOffline(db, ms),
    async auditHostOffline(host) {
      if (!auditOffline) return;
      const ctx: Ctx = { db, actor: { type: 'host', hostId: host.hostId, orgId: host.orgId, label: 'gateway' } };
      await svc.audit.record(ctx, {
        action: 'host.offline',
        targetType: 'host',
        targetId: host.hostId,
        result: 'warn',
        meta: { reason: 'no heartbeat' },
      });
    },
    async claimJobsForHost(hostId, limit) {
      const jobs = await svc.machines.claimJobsForHost(db, hostId, limit);
      return svc.computerBackups ? svc.computerBackups.addPass(hostId, jobs) : jobs;
    },
    computerBackups: svc.computerBackups,
    async hostsWithQueuedJobs(hostIds) {
      if (hostIds.length === 0) return [];
      const r = await db.$client.query<{ host_id: string }>(
        "SELECT DISTINCT host_id FROM jobs WHERE status = 'queued' AND host_id = ANY($1::text[])",
        [hostIds],
      );
      return r.rows.map((row) => row.host_id);
    },
    updateJobFromHost: (hostId, update) => svc.machines.updateJobFromHost(db, hostId, update),
    requeueStaleJobs: (ms) => svc.machines.requeueStaleJobs(db, ms),
    purgeScheduledDeletions: () => svc.machines.purgeScheduledDeletions(db),
    purgeExpired: () => svc.auth.purgeExpired(db),
    deliverOutbox: (transport) => svc.deliverOutbox(db, transport),
    ...(svc.runScheduledBackups
      ? { runBackupSchedule: () => (svc.runScheduledBackups as NonNullable<CoreServices['runScheduledBackups']>)(db) }
      : {}),
    async withAdvisoryLock(key, fn) {
      // Session-level advisory lock on a dedicated connection: one pass across all replicas.
      const client = await db.$client.connect();
      try {
        const r = await client.query<{ locked: boolean }>('select pg_try_advisory_lock($1) as locked', [key]);
        if (!r.rows[0]?.locked) return false;
        try {
          await fn();
        } finally {
          await client.query('select pg_advisory_unlock($1)', [key]);
        }
        return true;
      } finally {
        client.release();
      }
    },
    authenticateAgent: (token) => svc.agents.authenticateAgent(db, token),
    authorizeAction(agent, action, ip) {
      const ctx: Ctx = {
        db,
        ip,
        actor: { type: 'agent', agentId: agent.agentId, orgId: agent.orgId, label: agent.label },
      };
      return svc.agents.authorizeAction(ctx, action);
    },
    async hostGateway(of) {
      const [query, id] =
        'hostId' in of
          ? ['select gateway_url from hosts where id = $1', of.hostId]
          : [
              `select h.gateway_url from ai_agents a join machines m on m.id = a.machine_id join hosts h on h.id = m.host_id
               where a.id = $1`,
              of.agentId,
            ];
      const r = await db.$client.query<{ gateway_url: string | null }>(query, [id]);
      return r.rows[0]?.gateway_url ?? null;
    },
    async setHostGateway(hostId, url) {
      await db.$client.query('update hosts set gateway_url = $2 where id = $1', [hostId, url]);
    },
    async clearHostGateway(hostId, url) {
      await db.$client.query('update hosts set gateway_url = null where id = $1 and gateway_url = $2', [hostId, url]);
    },
    async locateMachine(orgId, machineId) {
      const r = await db.$client.query<{ host_id: string | null; external_ref: string | null; status: string }>(
        'SELECT host_id, external_ref, status FROM machines WHERE id = $1 AND org_id = $2',
        [machineId, orgId],
      );
      const row = r.rows[0];
      return row ? { hostId: row.host_id, externalRef: row.external_ref, status: row.status } : null;
    },
    async lostDesktops(open) {
      const r = await db.$client.query<{ id: string }>(
        `select x.id from unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::text[], $6::text[])
                as x(id, machine_id, user_id, org_id, host_id, view_id)
          where not exists (select 1 from memberships m join orgs o on o.id = m.org_id
                             where m.org_id = x.org_id and m.user_id = x.user_id and m.status = 'active' and o.deleted_at is null)
             or not exists (select 1 from sessions s where s.user_id = x.user_id and s.expires_at > now())
             or not exists (select 1 from machines c where c.id = x.machine_id and c.org_id = x.org_id and c.host_id = x.host_id)
             or (x.view_id is not null and not exists (
                  select 1 from view_requests v where v.id = x.view_id and v.status = 'accepted' and v.expires_at > now()))`,
        [
          open.map((d) => d.id),
          open.map((d) => d.machineId),
          open.map((d) => d.userId),
          open.map((d) => d.orgId),
          open.map((d) => d.hostId),
          open.map((d) => d.viewRequestId),
        ],
      );
      return r.rows.map((x) => x.id);
    },
    async listenJobs(onNotify, onError, onDesktop) {
      const client = await db.$client.connect();
      let closed = false;
      const onNotification = (msg: { channel: string; payload?: string }) => {
        if (msg.channel === 'pc_jobs') onNotify(msg.payload ? msg.payload : null);
        else if (msg.channel === 'pc_desktop' && msg.payload) onDesktop?.(msg.payload);
      };
      const onErr = (err: Error) => {
        if (closed) return;
        closed = true;
        client.removeListener('notification', onNotification);
        client.release(err);
        onError(err);
      };
      client.on('notification', onNotification);
      client.on('error', onErr);
      try {
        await client.query('LISTEN pc_jobs; LISTEN pc_desktop');
      } catch (e) {
        onErr(e as Error);
        throw e;
      }
      return {
        async close() {
          if (closed) return;
          closed = true;
          client.removeListener('notification', onNotification);
          client.removeListener('error', onErr);
          try {
            await client.query('UNLISTEN *');
            client.release();
          } catch (e) {
            client.release(e as Error);
          }
        },
      };
    },
    async close() {
      if (opts.ownsDb) await db.$client.end();
    },
  };
}
