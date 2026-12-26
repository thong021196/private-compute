/**
 * In-memory CoreAdapter used by the gateway unit/integration tests (the real-core tests use
 * @pc/core + PostgreSQL instead). Scope checks mirror SPEC §6 closely enough to exercise the
 * gateway's allow/block paths.
 */

import path from 'node:path';
import type { AgentScopes } from '@pc/core';
import type { TemplateItem } from '@pc/protocol';
import type {
  AgentAuth,
  Beat,
  CapacityInput,
  ClaimedJob,
  CoreAdapter,
  HostAuth,
  JobUpdateInput,
  MachineLocation,
  MailReport,
  MailTransport,
  RegisterHostInput,
} from '../src/core-adapter';

export interface FakeJob extends ClaimedJob {
  hostId: string;
  orgId: string;
  status: 'queued' | 'running' | 'succeeded' | 'failed';
  progress: number;
  step: string;
  error?: string;
  errorCode?: string;
  result?: Record<string, unknown>;
  updates: JobUpdateInput[];
}

export const defaultScopes = (over: Partial<AgentScopes> = {}): AgentScopes => ({
  folders: [{ path: '/data/reports', mode: 'write' }],
  web: ['*.minhan.vn'],
  hours: 'always',
  screen: true,
  shell: false,
  ...over,
});

export class FakeCore implements CoreAdapter {
  codes = new Map<string, string>(); // code → orgId
  hostTokens = new Map<string, HostAuth>();
  hosts = new Map<
    string,
    { orgId: string; status: string; lastSeen: Date | null; cpuPct: number; diskUsedGb: number; vms?: Beat['vms'] }
  >();
  beatCalls: Beat[][] = [];
  jobs: FakeJob[] = [];
  machines = new Map<string, MachineLocation & { orgId: string }>();
  agentTokens = new Map<string, AgentAuth>();
  audits: {
    action: string;
    result: string;
    agentId?: string;
    hostId?: string;
    tool?: string;
    path?: string;
    url?: string;
    reason?: string;
  }[] = [];
  stale: HostAuth[] = [];
  notify: ((hostId: string | null) => void) | null = null;
  listenFails = false;
  failHeartbeats = 0;
  authorizeCalls = 0;
  private seq = 0;

  addHost(token: string, hostId: string, orgId = 'org_1') {
    this.hostTokens.set(token, { hostId, orgId });
    this.hosts.set(hostId, { orgId, status: 'registering', lastSeen: null, cpuPct: 0, diskUsedGb: 0 });
  }

  addJob(j: Partial<FakeJob> & { hostId: string; type: string }): FakeJob {
    const job: FakeJob = {
      id: `job_${++this.seq}`,
      orgId: 'org_1',
      machineId: null,
      payload: {},
      status: 'queued',
      progress: 0,
      step: '',
      updates: [],
      ...j,
    };
    this.jobs.push(job);
    return job;
  }

  async registerHost(input: RegisterHostInput) {
    const orgId = this.codes.get(input.code);
    if (!orgId) throw Object.assign(new Error('invalid code'), { code: 'NOT_FOUND' });
    this.codes.delete(input.code);
    const hostId = `hst_${++this.seq}`;
    const token = `pch_${hostId}_secret`;
    this.addHost(token, hostId, orgId);
    return { hostId, orgId, token };
  }

  async authenticateHost(token: string) {
    return this.hostTokens.get(token) ?? null;
  }

  async recordHeartbeats(beats: Beat[]) {
    if (this.failHeartbeats > 0) {
      this.failHeartbeats--;
      throw new Error('db down');
    }
    this.beatCalls.push(beats);
    for (const b of beats) {
      const h = this.hosts.get(b.hostId);
      if (h)
        Object.assign(h, {
          status: 'online',
          lastSeen: b.at,
          cpuPct: b.cpuPct,
          diskUsedGb: b.diskUsedGb,
          ...(b.vms ? { vms: b.vms } : {}),
        });
    }
  }

  async markStaleHostsOffline(olderThanMs: number) {
    const out: HostAuth[] = [...this.stale];
    this.stale = [];
    const now = Date.now();
    for (const [hostId, h] of this.hosts) {
      if (h.status === 'online' && h.lastSeen && now - h.lastSeen.getTime() > olderThanMs) {
        h.status = 'offline';
        out.push({ hostId, orgId: h.orgId });
      }
    }
    return out;
  }

  async auditHostOffline(host: HostAuth) {
    this.audits.push({ action: 'host.offline', result: 'warn', hostId: host.hostId });
  }

  async claimJobsForHost(hostId: string, limit: number) {
    const claimed = this.jobs.filter((j) => j.hostId === hostId && j.status === 'queued').slice(0, limit);
    for (const j of claimed) j.status = 'running';
    return claimed.map(({ id, type, machineId, payload }) => ({ id, type, machineId, payload }));
  }

  async hostsWithQueuedJobs(hostIds: string[]) {
    const set = new Set(hostIds);
    return [...new Set(this.jobs.filter((j) => j.status === 'queued' && set.has(j.hostId)).map((j) => j.hostId))];
  }

  async updateJobFromHost(hostId: string, u: JobUpdateInput) {
    const job = this.jobs.find((j) => j.id === u.jobId && j.hostId === hostId);
    if (!job) throw Object.assign(new Error('job not found'), { code: 'NOT_FOUND' });
    job.updates.push(u);
    Object.assign(job, {
      status: u.status,
      progress: u.progress,
      step: u.step,
      error: u.error,
      errorCode: u.errorCode,
      result: u.result,
    });
    if (job.machineId && job.type === 'create_vm') {
      const m = this.machines.get(job.machineId);
      if (m && u.status === 'succeeded')
        Object.assign(m, { status: 'running', externalRef: String(u.result?.externalRef ?? '') });
      if (m && u.status === 'failed') m.status = 'error';
    }
  }

  requeued = 0;
  purgeCalls = 0;
  expiredCalls = 0;
  /** Advisory locks "held by another replica". */
  heldLocks = new Set<number>();
  capacityCalls: { hostId: string; input: CapacityInput }[] = [];
  mailCalls = 0;
  mailReport: MailReport = { claimed: 0, sent: 0, retried: 0, failed: 0 };
  async updateCapacity(hostId: string, input: CapacityInput) {
    this.capacityCalls.push({ hostId, input });
    return { changed: [] };
  }
  async hostGateway() {
    return null;
  }
  async setHostGateway() {}
  async clearHostGateway() {}
  templates = new Map<string, TemplateItem[]>();
  async syncTemplates(hostId: string, items: TemplateItem[]) {
    this.templates.set(hostId, items);
  }
  accounts = new Map<string, { username: string; password: string }>();
  async guestAccount(machineId: string) {
    return this.accounts.get(machineId) ?? null;
  }
  async deliverOutbox(transport: MailTransport) {
    this.mailCalls++;
    if (this.mailReport.sent > 0) {
      await transport.sendMail({
        from: 'pc@x',
        to: 'lan@minhan.vn',
        subject: 'Mã đăng nhập',
        text: '123456',
        messageId: '<m1@x>',
        headers: {},
      });
    }
    return this.mailReport;
  }
  async purgeScheduledDeletions() {
    this.purgeCalls++;
    return { machineIds: this.purgeCalls === 1 ? ['mch_old'] : [] };
  }
  async purgeExpired() {
    this.expiredCalls++;
  }
  async withAdvisoryLock(key: number, fn: () => Promise<void>) {
    if (this.heldLocks.has(key)) return false;
    this.heldLocks.add(key);
    try {
      await fn();
    } finally {
      this.heldLocks.delete(key);
    }
    return true;
  }
  async requeueStaleJobs(_olderThanMs: number) {
    return this.requeued;
  }

  async authenticateAgent(token: string) {
    const a = this.agentTokens.get(token);
    return a ? { ...a, scopes: structuredClone(a.scopes) } : null;
  }

  async authorizeAction(agent: AgentAuth, action: { tool: string; path?: string; url?: string }) {
    this.authorizeCalls++;
    const decide = (): { allowed: boolean; reason?: string } => {
      if (agent.status === 'paused' || agent.status === 'stopped')
        return { allowed: false, reason: `agent is ${agent.status}` };
      if (action.path !== undefined) {
        const p = path.posix.normalize(action.path);
        const write = action.tool === 'write_file' || action.tool === 'move_to_trash';
        const ok = agent.scopes.folders.some(
          (f) => (p === f.path || p.startsWith(`${f.path}/`)) && (!write || f.mode === 'write'),
        );
        if (!ok) return { allowed: false, reason: `${p} is outside the allowed folders` };
      }
      if (action.url !== undefined) {
        const host = new URL(action.url).hostname;
        const ok = agent.scopes.web.some((w) => (w.startsWith('*.') ? host.endsWith(w.slice(1)) : host === w));
        if (!ok) return { allowed: false, reason: `${host} is not on the allowlist` };
      }
      if (action.tool === 'run_command' && !agent.scopes.shell)
        return { allowed: false, reason: 'shell is not allowed' };
      return { allowed: true };
    };
    const d = decide();
    this.audits.push({
      action: 'agent.action',
      result: d.allowed ? 'ok' : 'blocked',
      agentId: agent.agentId,
      tool: action.tool,
      path: action.path,
      url: action.url,
      reason: d.reason,
    });
    return d;
  }

  async locateMachine(orgId: string, machineId: string) {
    const m = this.machines.get(machineId);
    if (!m || m.orgId !== orgId) return null;
    return { hostId: m.hostId, externalRef: m.externalRef, status: m.status };
  }

  lost: string[] = [];
  async lostDesktops() {
    return this.lost;
  }
  async listenJobs(onNotify: (hostId: string | null) => void) {
    if (this.listenFails) throw new Error('LISTEN failed');
    this.notify = onNotify;
    return {
      close: async () => {
        this.notify = null;
      },
    };
  }

  async close() {}
}
