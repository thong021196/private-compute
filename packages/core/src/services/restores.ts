/**
 * Backup restore: browse a backup, restore one file/folder to the running machine, restore a whole machine in place
 * or as a new copy on a server with room.
 *
 * RBAC: owners/admins may restore anything; the machine's own user (machines.owner_user_id) may browse and restore
 * files of their own machine — never a whole machine. Other people get NOT_FOUND (no id probing), other staff
 * FORBIDDEN. Every restore is audited (`backup.restore_file`, `backup.restore_vm`) in the job's transaction.
 *
 * Browsing is synchronous: core signs a short-lived internal request (lib/internal-token) and the gateway asks the
 * host agent that holds the archive (`backup_list` system tool). Tests inject `setBackupBrowser`.
 */
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import type { BackupEntryDto, Ctx, RestoreService, RestoreTargetDto } from '../contracts';
import type { Db } from '../db';
import { AppError } from '../errors';
import { newId } from '../ids';
import { env } from '../lib/env';
import { notFound, parse } from '../lib/errors';
import { signInternalToken } from '../lib/internal-token';
import { isAdmin, isStaff, orgOf, userOf } from '../lib/rbac';
import { encryptSecret, SECRET_CONTEXT } from '../lib/secret-box';
import { arr, one, rows } from '../lib/sql';
import { cleanName } from '../lib/text';
import { inTx } from '../lib/tx';
import { FILES_BACKED_UP, freeDiskGb } from '../lib/ubuntu-servers';
import { recordAudit } from './audit';
import { aiCapable, createJobs, guestAccount, lockHostCapacity } from './machines';
import { loadOrg } from './orgs';

export const BACKUP_LIST_AUDIENCE = 'backup_list';
const idSchema = z.string().min(1).max(64);
const pathSchema = z
  .string()
  .max(4096)
  .refine((p) => !p.includes('\0'), 'invalid path');

// ---------------------------------------------------------------------------------------------
// Browsing transport
// ---------------------------------------------------------------------------------------------
export interface BackupBrowseRequest {
  orgId: string;
  hostId: string;
  machineId: string;
  externalRef: string;
  backupId: string;
  location: string;
  path: string;
  /** Kept file by file in the gateway's storage (computer-backup.ts), not on the server. */
  filesOnly: boolean;
}
export interface BackupBrowseResult {
  path: string;
  entries: { name: string; type: 'file' | 'dir' | 'other'; size: number; modifiedAt: string | null; path?: string }[];
}
export type BackupBrowser = (req: BackupBrowseRequest) => Promise<BackupBrowseResult>;

const BROWSE_REASON: Record<string, { code: 'CONFLICT' | 'NOT_FOUND' | 'VALIDATION'; reason: string }> = {
  HOST_OFFLINE: { code: 'CONFLICT', reason: 'host_offline' },
  TIMEOUT: { code: 'CONFLICT', reason: 'host_timeout' },
  NOT_FOUND: { code: 'NOT_FOUND', reason: 'backup_missing' },
  UNSUPPORTED: { code: 'CONFLICT', reason: 'agent_outdated' },
  INVALID_REQUEST: { code: 'VALIDATION', reason: 'backup_path_invalid' },
  PERMISSION_DENIED: { code: 'VALIDATION', reason: 'backup_path_invalid' },
};

/** Maps a gateway/host error code to an AppError with a stable `details.reason` (+ `errorCode`). */
export function browseError(errorCode: string | null | undefined): AppError {
  const m = (errorCode && BROWSE_REASON[errorCode]) || { code: 'CONFLICT' as const, reason: 'backup_unreadable' };
  return new AppError(m.code, 'The backup could not be read right now', {
    reason: m.reason,
    errorCode: errorCode ?? 'INTERNAL',
  });
}

/** Default transport: signed POST to the gateway's internal endpoint (GATEWAY_URL). */
export const gatewayBackupBrowser: BackupBrowser = async (req) => {
  const token = signInternalToken({ aud: BACKUP_LIST_AUDIENCE, ...req });
  let res: Response;
  try {
    // GATEWAY_INTERNAL_URL: the gateway as seen from the web container (defaults to the public GATEWAY_URL).
    const base = (process.env.GATEWAY_INTERNAL_URL || env.gatewayUrl).replace(/\/+$/, '');
    res = await fetch(`${base}/v1/internal/backup-files`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json' },
      body: '{}',
      signal: AbortSignal.timeout(30_000),
    });
  } catch {
    throw new AppError('CONFLICT', 'The gateway cannot be reached', {
      reason: 'gateway_unreachable',
      errorCode: 'HOST_OFFLINE',
    });
  }
  const json = (await res.json().catch(() => null)) as
    | (BackupBrowseResult & { error?: { code?: string } })
    | { error?: { code?: string } }
    | null;
  if (!res.ok || !json || !('entries' in json)) throw browseError(json?.error?.code ?? null);
  return json;
};

let browser: BackupBrowser = gatewayBackupBrowser;
/** Tests replace the transport; `null` restores the gateway transport. */
export function setBackupBrowser(fn: BackupBrowser | null): void {
  browser = fn ?? gatewayBackupBrowser;
}

// ---------------------------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------------------------
const WIN_ROOT = /^[A-Za-z]:\\?$/;
const isWin = (p: string) => /^[A-Za-z]:(\\|$)/.test(p);

/** Normalises '' → '/', 'C:' → 'C:\', strips trailing separators (except roots). */
export function normalizeBackupPath(p: string | undefined | null): string {
  const s = (p ?? '').trim();
  if (s === '' || s === '/' || s === '\\') return '/';
  if (WIN_ROOT.test(s)) return `${s.slice(0, 2).toUpperCase()}\\`;
  if (isWin(s))
    return `${s.slice(0, 1).toUpperCase()}${s
      .slice(1)
      .replace(/[\\/]+/g, '\\')
      .replace(/\\+$/, '')}`;
  return `/${s.replace(/\/+/g, '/').replace(/^\/+|\/+$/g, '')}`;
}

/** Parent folder in the backup tree ('/' lists the drives of a Windows machine); null at the top. */
export function parentBackupPath(p: string): string | null {
  const n = normalizeBackupPath(p);
  if (n === '/') return null;
  if (isWin(n)) {
    if (WIN_ROOT.test(n)) return '/';
    const i = n.lastIndexOf('\\');
    return i <= 2 ? n.slice(0, 3) : n.slice(0, i);
  }
  const i = n.lastIndexOf('/');
  return i <= 0 ? '/' : n.slice(0, i);
}

export function joinBackupPath(dir: string, name: string): string {
  const d = normalizeBackupPath(dir);
  if (d === '/') return WIN_ROOT.test(name) ? normalizeBackupPath(name) : `/${name}`;
  if (isWin(d)) return d.endsWith('\\') ? `${d}${name}` : `${d}\\${name}`;
  return `${d}/${name}`;
}

/** "Restored 2026-12-18 23-04" / "Đã khôi phục 18-12-2026 23-04" in the org's language and timezone. */
export function restoredFolderName(locale: string, timeZone: string, at: Date): string {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-GB', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    })
      .formatToParts(at)
      .map((x) => [x.type, x.value]),
  );
  return locale === 'en'
    ? `Restored ${parts.year}-${parts.month}-${parts.day} ${parts.hour}-${parts.minute}`
    : `Đã khôi phục ${parts.day}-${parts.month}-${parts.year} ${parts.hour}-${parts.minute}`;
}

// ---------------------------------------------------------------------------------------------
// Loading + RBAC
// ---------------------------------------------------------------------------------------------
interface RestoreMachine {
  id: string;
  name: string;
  kind: 'employee' | 'shared' | 'agent' | 'physical';
  status: string;
  hostId: string | null;
  ownerUserId: string | null;
  externalRef: string | null;
  templateId: string | null;
  os: string;
  vcpu: number;
  ramMb: number;
  diskGb: number;
  backupMode: string;
  hostPlatform: string | null;
}
interface RestoreBackup {
  id: string;
  status: string;
  location: string | null;
  startedAt: Date;
  finishedAt: Date | null;
}

async function loadForRestore(
  ctx: Ctx,
  machineId: string,
  backupId: string | null,
  need: 'file' | 'machine',
  lock = false,
): Promise<{ m: RestoreMachine; b: RestoreBackup | null }> {
  const u = userOf(ctx);
  const orgId = orgOf(ctx);
  const m = await one<RestoreMachine>(
    ctx.db,
    sql`select id, name, kind, status, host_id as "hostId", owner_user_id as "ownerUserId", external_ref as "externalRef",
               template_id as "templateId", os, vcpu, ram_mb as "ramMb", disk_gb as "diskGb", backup_mode as "backupMode",
               (select h.platform from hosts h where h.id = host_id) as "hostPlatform"
        from machines where id = ${parse(idSchema, machineId)} and org_id = ${orgId} ${lock ? sql`for update` : sql``}`,
  );
  if (!m) throw notFound('Machine');
  const admin = isAdmin(u.role);
  const own = m.ownerUserId === u.userId;
  if (need === 'machine' && !admin) {
    if (own || isStaff(u.role))
      throw new AppError('FORBIDDEN', 'Only owners and admins can restore a whole machine', {
        reason: 'restore_machine_admin_only',
      });
    throw notFound('Machine');
  }
  if (need === 'file' && !admin && !own) {
    if (isStaff(u.role))
      throw new AppError('FORBIDDEN', "Only admins and the machine's user can restore its files", {
        reason: 'restore_owner_or_admin',
      });
    throw notFound('Machine');
  }
  if (need === 'machine' && FILES_BACKED_UP.includes(m.hostPlatform))
    throw new AppError('VALIDATION', 'Only the files of this computer are backed up', { reason: 'files_only' });
  if (!backupId) return { m, b: null };
  const b = await one<RestoreBackup>(
    ctx.db,
    sql`select id, status, location, started_at as "startedAt", finished_at as "finishedAt"
        from backups where id = ${parse(idSchema, backupId)} and machine_id = ${m.id} and org_id = ${orgId}`,
  );
  if (!b) throw notFound('Backup');
  if (b.status !== 'ok' || !b.location)
    throw new AppError('CONFLICT', 'This backup cannot be restored', { reason: 'backup_not_restorable' });
  return { m, b };
}

async function assertNoRestoreRunning(db: Db, machineId: string): Promise<void> {
  const busy = await one<{ n: number }>(
    db,
    sql`select count(*)::int as n from jobs where machine_id = ${machineId}
          and type in ('restore_vm', 'restore_file') and status in ('queued', 'running')`,
  );
  if ((busy?.n ?? 0) > 0)
    throw new AppError('CONFLICT', 'A restore is already running for this machine', { reason: 'restore_in_progress' });
}

const actorId = (ctx: Ctx) => (ctx.actor.type === 'user' ? ctx.actor.userId : null);

// ---------------------------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------------------------
export const restores: RestoreService = {
  async browseBackup(ctx, machineId, backupId, path) {
    const { m, b } = await loadForRestore(ctx, machineId, backupId, 'file');
    if (!b?.location)
      throw new AppError('CONFLICT', 'This backup cannot be restored', { reason: 'backup_not_restorable' });
    if (!m.hostId || !m.externalRef)
      throw new AppError('CONFLICT', 'The machine has no server', { reason: 'machine_no_host' });
    const dir = normalizeBackupPath(parse(pathSchema, path ?? '/'));
    const res = await browser({
      orgId: orgOf(ctx),
      hostId: m.hostId,
      machineId: m.id,
      externalRef: m.externalRef,
      backupId: b.id,
      location: b.location,
      path: dir,
      filesOnly: FILES_BACKED_UP.includes(m.hostPlatform),
    });
    const entries: BackupEntryDto[] = (Array.isArray(res.entries) ? res.entries : [])
      .slice(0, 5000)
      .filter((e) => e && typeof e.name === 'string' && e.name.length > 0 && e.name.length <= 255)
      .map((e) => ({
        name: e.name,
        type: (e.type === 'dir' || e.type === 'file' ? e.type : 'other') as BackupEntryDto['type'],
        size: Number.isFinite(e.size) ? Math.max(0, Number(e.size)) : 0,
        modifiedAt: typeof e.modifiedAt === 'string' ? e.modifiedAt : null,
        path: typeof e.path === 'string' && e.path ? normalizeBackupPath(e.path) : joinBackupPath(dir, e.name),
      }))
      .sort((x, y) => (x.type === y.type ? x.name.localeCompare(y.name) : x.type === 'dir' ? -1 : 1));
    return { path: dir, parent: parentBackupPath(dir), entries };
  },

  async restoreFile(ctx, machineId, input) {
    const p = parse(
      z.object({ backupId: idSchema, path: pathSchema.min(1), targetMachineId: idSchema.optional() }),
      input ?? {},
    );
    const target = normalizeBackupPath(p.path);
    if (target === '/' || WIN_ROOT.test(target))
      throw new AppError('VALIDATION', 'Pick a file or a folder inside the backup', {
        reason: 'backup_path_invalid',
        field: 'path',
      });
    const orgId = orgOf(ctx);
    return inTx(ctx, async (c) => {
      const { m: source, b } = await loadForRestore(c, machineId, p.backupId, 'file', true);
      if (!b?.location)
        throw new AppError('CONFLICT', 'This backup cannot be restored', { reason: 'backup_not_restorable' });
      let m = source;
      if (p.targetMachineId && p.targetMachineId !== source.id) {
        // Files of a lost computer go to another one of the same person (or, for admins, of anyone).
        m = (await loadForRestore(c, p.targetMachineId, null, 'file', true)).m;
        if (![source, m].every((x) => FILES_BACKED_UP.includes(x.hostPlatform) && aiCapable(x)))
          throw new AppError('VALIDATION', 'Choose another Ubuntu computer whose files are backed up', {
            field: 'targetMachineId',
          });
      }
      if (!m.hostId || !m.externalRef)
        throw new AppError('CONFLICT', 'The machine has no server', { reason: 'machine_no_host' });
      if (m.status !== 'running')
        throw new AppError('CONFLICT', 'Turn the machine on to restore files into it', {
          reason: `machine_${m.status}`,
        });
      const org = await loadOrg(c.db, orgId);
      const folderName = restoredFolderName(org.locale, org.timezone, b.finishedAt ?? b.startedAt);
      const batchId = newId('bat');
      const [jobId] = await createJobs(c.db, [
        {
          orgId,
          hostId: m.hostId,
          machineId: m.id,
          batchId,
          type: 'restore_file',
          payload: {
            machineId: m.id,
            externalRef: m.externalRef,
            backupId: b.id,
            location: b.location,
            path: target,
            folderName,
            ...(m === source ? {} : { sourceMachineId: source.id }),
          },
          createdBy: actorId(c),
        },
      ]);
      await recordAudit(c, {
        action: 'backup.restore_file',
        targetType: 'machine',
        targetId: m.id,
        targetLabel: m.name,
        meta: {
          backupId: b.id,
          backupAt: (b.finishedAt ?? b.startedAt).toISOString(),
          path: target,
          folderName,
          jobId,
          ...(m === source ? {} : { from: source.name }),
          byOwner: ctx.actor.type === 'user' && ctx.actor.userId === m.ownerUserId,
        },
      });
      return { jobId: jobId as string, batchId, folderName };
    });
  },

  async restoreMachine(ctx, machineId, input) {
    const p = parse(
      z.discriminatedUnion('mode', [
        z.object({ mode: z.literal('in_place'), backupId: idSchema, confirmName: z.string().max(200) }),
        z.object({
          mode: z.literal('copy'),
          backupId: idSchema,
          hostId: idSchema,
          name: z.string().transform(cleanName).pipe(z.string().min(1).max(40)).optional(),
        }),
      ]),
      input ?? {},
    );
    const orgId = orgOf(ctx);
    return inTx(ctx, async (c) => {
      const { m, b } = await loadForRestore(c, machineId, p.backupId, 'machine', true);
      if (!b?.location)
        throw new AppError('CONFLICT', 'This backup cannot be restored', { reason: 'backup_not_restorable' });
      if (!m.externalRef || !m.hostId)
        throw new AppError('CONFLICT', 'The machine has no server', { reason: 'machine_no_host' });
      const backupAt = (b.finishedAt ?? b.startedAt).toISOString();
      const batchId = newId('bat');
      if (p.mode === 'in_place') {
        if (cleanName(p.confirmName) !== m.name)
          throw new AppError('VALIDATION', 'Type the machine name to confirm', {
            field: 'confirmName',
            reason: 'confirm_name',
          });
        if (m.status === 'creating' || m.status === 'deleting')
          throw new AppError('CONFLICT', 'The machine is busy', { reason: `machine_${m.status}` });
        // A copy never touches the source machine; replacing its disk must not overlap another restore.
        await assertNoRestoreRunning(c.db, m.id);
        const [jobId] = await createJobs(c.db, [
          {
            orgId,
            hostId: m.hostId,
            machineId: m.id,
            batchId,
            type: 'restore_vm',
            payload: {
              mode: 'in_place',
              machineId: m.id,
              externalRef: m.externalRef,
              sourceRef: m.externalRef,
              location: b.location,
              backupId: b.id,
              name: m.name,
              vcpu: m.vcpu,
              ramMb: m.ramMb,
              diskGb: m.diskGb,
              prevStatus: m.status,
            },
            createdBy: actorId(c),
          },
        ]);
        await recordAudit(c, {
          action: 'backup.restore_vm',
          targetType: 'machine',
          targetId: m.id,
          targetLabel: m.name,
          result: 'warn',
          meta: { mode: 'in_place', backupId: b.id, backupAt, jobId },
        });
        return { jobId: jobId as string, batchId, machineId: m.id, name: m.name };
      }
      // Copy: a new machine on a server with room (same capacity rule as provisioning).
      const cap = await lockHostCapacity(c.db, orgId, p.hostId);
      if (m.ramMb > cap.freeRamMb || m.diskGb > cap.freeDiskGb) {
        throw new AppError('CAPACITY', 'Not enough free capacity on this server', {
          freeRamMb: Math.max(0, cap.freeRamMb),
          freeDiskGb: Math.max(0, cap.freeDiskGb),
          requestedRamMb: m.ramMb,
          requestedDiskGb: m.diskGb,
          hostId: cap.id,
        });
      }
      const org = await loadOrg(c.db, orgId);
      const suffix = org.locale === 'en' ? ' (restored)' : ' (khôi phục)';
      const name = p.name ?? cleanName(`${m.name.slice(0, 40 - suffix.length)}${suffix}`);
      const newMachineId = newId('mch');
      const account = await guestAccount(c.db, m.id); // the copied disk has the same account
      await c.db.execute(
        sql`insert into machines (id, org_id, name, kind, host_id, template_id, owner_user_id, os, vcpu, ram_mb, disk_gb, status, backup_mode, guest_password, meta)
            values (${newMachineId}, ${orgId}, ${name}, ${m.kind}::machine_kind, ${cap.id}, ${m.templateId}, ${m.ownerUserId}, ${m.os},
                    ${m.vcpu}, ${m.ramMb}, ${m.diskGb}, 'creating', ${m.backupMode === 'none' ? 'local' : m.backupMode}::backup_mode,
                    ${account && encryptSecret(account.password, SECRET_CONTEXT.guestPassword(newMachineId))},
                    ${JSON.stringify({ restoredFrom: { machineId: m.id, backupId: b.id, backupAt } })}::jsonb)`,
      );
      if (m.kind === 'shared') {
        await c.db.execute(
          sql`insert into machine_access (machine_id, user_id) select ${newMachineId}, user_id from machine_access where machine_id = ${m.id}`,
        );
      }
      const [jobId] = await createJobs(c.db, [
        {
          orgId,
          hostId: cap.id,
          machineId: newMachineId,
          batchId,
          type: 'restore_vm',
          payload: {
            mode: 'copy',
            machineId: newMachineId,
            sourceRef: m.externalRef,
            sourceMachineId: m.id,
            location: b.location,
            backupId: b.id,
            name,
            vcpu: m.vcpu,
            ramMb: m.ramMb,
            diskGb: m.diskGb,
          },
          createdBy: actorId(c),
        },
      ]);
      await recordAudit(c, {
        action: 'backup.restore_vm',
        targetType: 'machine',
        targetId: m.id,
        targetLabel: m.name,
        meta: {
          mode: 'copy',
          backupId: b.id,
          backupAt,
          jobId,
          newMachineId,
          newName: name,
          hostId: cap.id,
          hostName: cap.name,
        },
      });
      return { jobId: jobId as string, batchId, machineId: newMachineId, name };
    });
  },

  async restoreTargets(ctx, machineId, backupId) {
    const { m } = await loadForRestore(ctx, machineId, backupId ?? null, 'machine');
    const orgId = orgOf(ctx);
    const hs = await rows<{
      id: string;
      name: string;
      status: RestoreTargetDto['status'];
      freeRamMb: number;
      freeDiskGb: number;
    }>(
      ctx.db,
      sql`select h.id, h.name, h.status, ${freeDiskGb} as "freeDiskGb",
                 (h.ram_mb - (select coalesce(sum(ram_mb), 0) from machines where host_id = h.id and status <> 'deleting'))::int as "freeRamMb"
          from hosts h
          where h.org_id = ${orgId} and h.kind = 'server' and h.platform <> 'incus'
          order by (h.id = ${m.hostId}) desc, (h.status = 'online') desc, h.name`,
    );
    return hs.map((h) => ({
      hostId: h.id,
      name: h.name,
      status: h.status,
      freeRamMb: Math.max(0, h.freeRamMb),
      freeDiskGb: Math.max(0, h.freeDiskGb),
      fits: h.freeRamMb >= m.ramMb && h.freeDiskGb >= m.diskGb,
      holdsBackup: h.id === m.hostId,
    }));
  },
};

/**
 * Called by machines.updateJobFromHost (same transaction) when a restore job ends: the restored machine runs again
 * (in place) or the new copy becomes a normal running machine. An in-place restore that failed before the disk was
 * touched leaves the machine as it was; a failure while replacing the disk marks it `error`.
 */
export async function applyRestoreJobResult(
  tx: Db,
  job: { type: string; machineId: string | null; payload: Record<string, unknown> },
  ok: boolean,
  update: { step: string; result?: Record<string, unknown> },
): Promise<void> {
  if (job.type !== 'restore_vm' || !job.machineId) return;
  const extRef = typeof update.result?.externalRef === 'string' ? update.result.externalRef : null;
  if (ok) {
    await tx.execute(
      sql`update machines set status = 'running', external_ref = coalesce(${extRef}, external_ref)
          where id = ${job.machineId} and status <> 'deleting'`,
    );
    return;
  }
  if (job.payload.mode === 'copy') {
    await tx.execute(sql`update machines set status = 'error' where id = ${job.machineId} and status = 'creating'`);
    return;
  }
  const touched = ['replacing_disk', 'starting'].includes(update.step);
  if (touched)
    await tx.execute(sql`update machines set status = 'error' where id = ${job.machineId} and status <> 'deleting'`);
}

/** Ids of backups that can be restored (status ok and an archive location), for list views. */
export async function restorableBackupIds(db: Db, ids: string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const r = await rows<{ id: string }>(
    db,
    sql`select id from backups where id = any(${arr(ids)}::text[]) and location is not null and status = 'ok'`,
  );
  return new Set(r.map((x) => x.id));
}
