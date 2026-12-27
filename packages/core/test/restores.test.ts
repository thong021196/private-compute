import { sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  type BackupBrowseRequest,
  browseError,
  machines,
  normalizeBackupPath,
  parentBackupPath,
  restoredFolderName,
  restores,
  setBackupBrowser,
  signInternalToken,
  verifyInternalToken,
} from '../src/index';
import { one, rows } from '../src/lib/sql';
import {
  auditRows,
  createHost,
  createMachine,
  createTestDb,
  type SeededOrg,
  seedOrg,
  type TestDb,
} from '../src/testing';
import { expectCode } from './helpers/expect';

let t: TestDb;
let o: SeededOrg;
let other: SeededOrg;
let backupId: string; // restorable backup of Lan's machine (member-owned)
let ownerBackupId: string; // restorable backup of the owner's machine
let failedBackupId: string;
const calls: BackupBrowseRequest[] = [];

async function addBackup(machineId: string, orgId: string, opts: { status?: string; location?: string | null } = {}) {
  const id = `bak_${Math.random().toString(36).slice(2, 12)}`;
  await t.db.execute(
    sql`insert into backups (id, org_id, machine_id, started_at, finished_at, size_bytes, status, location)
        values (${id}, ${orgId}, ${machineId}, now() - interval '1 day', now() - interval '23 hours', 1000,
                ${opts.status ?? 'ok'}, ${opts.location === undefined ? `mock://ref/${id}` : opts.location})`,
  );
  return id;
}

beforeAll(async () => {
  t = await createTestDb();
  o = await seedOrg(t.db, { machines: true, agents: true });
  other = await seedOrg(t.db, { machines: true });
  backupId = await addBackup(o.machineIds.member as string, o.orgId);
  ownerBackupId = await addBackup(o.machineIds.owner as string, o.orgId);
  failedBackupId = await addBackup(o.machineIds.member as string, o.orgId, { status: 'failed', location: null });
  setBackupBrowser(async (req) => {
    calls.push(req);
    if (req.path === '/')
      return { path: '/', entries: [{ name: 'C:', type: 'dir', size: 0, modifiedAt: null, path: 'C:\\' }] };
    if (req.path === 'C:\\Users')
      return {
        path: req.path,
        entries: [
          { name: 'zeta.txt', type: 'file', size: 12, modifiedAt: '2026-12-18T10:00:00.000Z' },
          { name: 'lan', type: 'dir', size: 0, modifiedAt: null },
          { name: '', type: 'file', size: 1, modifiedAt: null },
        ],
      };
    throw browseError('NOT_FOUND');
  });
});
afterEach(() => {
  calls.length = 0;
});
afterAll(async () => {
  setBackupBrowser(null);
  await t?.drop();
});

describe('files of added computers', () => {
  afterEach(() => {
    delete process.env.PC_BACKUP_REMOTE;
  });
  const uid = (ctx: SeededOrg['ctx']['member']) => (ctx.actor as { userId: string }).userId;
  const computer = (orgId: string, name: string, ownerUserId: string, os = 'Ubuntu 24.04.3 LTS') =>
    createMachine(t.db, orgId, { name, kind: 'physical', os, ownerUserId });

  it('are restored on the same computer or another Ubuntu computer the person may use', async () => {
    const mine = await computer(o.orgId, 'VPS cũ', uid(o.ctx.member));
    const next = await computer(o.orgId, 'VPS mới', uid(o.ctx.member));
    const bosses = await computer(o.orgId, 'VPS của sếp', uid(o.ctx.owner));
    const windows = await computer(o.orgId, 'PC Windows', uid(o.ctx.member), 'Windows 11 Pro');
    const foreign = await computer(other.orgId, 'VPS công ty khác', uid(other.ctx.member));
    const copy = await addBackup(mine, o.orgId, { location: 'a1b2c3d4' });
    const restore = (targetMachineId?: string, ctx = o.ctx.member) =>
      restores.restoreFile(ctx, mine, { backupId: copy, path: '/home/pc/Documents', targetMachineId });
    const jobOf = async (jobId: string) =>
      one<{ machineId: string; from: string | null }>(
        t.db,
        sql`select machine_id as "machineId", payload->>'sourceMachineId' as "from" from jobs where id = ${jobId}`,
      );
    expect(await jobOf((await restore()).jobId)).toEqual({ machineId: mine, from: null });
    expect(await jobOf((await restore(next)).jobId)).toEqual({ machineId: next, from: mine });
    expect(await jobOf((await restore(bosses, o.ctx.admin)).jobId)).toEqual({ machineId: bosses, from: mine });
    await expectCode(restore(bosses), 'NOT_FOUND');
    await expectCode(restore(foreign, o.ctx.admin), 'NOT_FOUND');
    await expectCode(restore(windows), 'VALIDATION');
    await expectCode(restore(o.machineIds.member as string), 'VALIDATION');
    await expectCode(
      restores.restoreMachine(o.ctx.admin, mine, { mode: 'in_place', backupId: copy, confirmName: 'VPS cũ' }),
      'VALIDATION',
      'files_only',
    );
  });

  it('are backed up only when the installation has storage, and a computer whose agent is away shows as off', async () => {
    const id = await computer(o.orgId, 'VPS sao lưu', uid(o.ctx.member));
    const windows = await computer(o.orgId, 'PC Windows 2', uid(o.ctx.member), 'Windows 11 Pro');
    expect((await machines.getMachine(o.ctx.admin, id)).backupMode).toBe('na');
    await expectCode(machines.backupNow(o.ctx.admin, [id]), 'VALIDATION');
    process.env.PC_BACKUP_REMOTE = 'offsite:files';
    expect(await machines.getMachine(o.ctx.admin, id)).toMatchObject({ backupMode: 'files', status: 'running' });
    expect((await machines.getMachine(o.ctx.admin, windows)).backupMode).toBe('na');
    expect((await machines.backupNow(o.ctx.admin, [id])).jobIds).toHaveLength(1);
    await t.db.execute(
      sql`update hosts set status = 'offline' where id = (select host_id from machines where id = ${id})`,
    );
    expect((await machines.getMachine(o.ctx.admin, id)).status).toBe('stopped');
  });
});

describe('backup paths', () => {
  it('normalises Windows and POSIX paths and walks up to the drive list', () => {
    expect(normalizeBackupPath('')).toBe('/');
    expect(normalizeBackupPath('c:')).toBe('C:\\');
    expect(normalizeBackupPath('C:\\Users\\lan\\')).toBe('C:\\Users\\lan');
    expect(normalizeBackupPath('/home//agent/')).toBe('/home/agent');
    expect(parentBackupPath('C:\\Users\\lan')).toBe('C:\\Users');
    expect(parentBackupPath('C:\\Users')).toBe('C:\\');
    expect(parentBackupPath('C:\\')).toBe('/');
    expect(parentBackupPath('/home')).toBe('/');
    expect(parentBackupPath('/')).toBeNull();
  });

  it('names the restore folder in the org language and timezone (never a path separator)', () => {
    const at = new Date('2026-12-18T16:04:00Z');
    expect(restoredFolderName('vi', 'Asia/Ho_Chi_Minh', at)).toBe('Đã khôi phục 18-12-2026 23-04');
    expect(restoredFolderName('en', 'Asia/Ho_Chi_Minh', at)).toBe('Restored 2026-12-18 23-04');
  });
});

describe('internal tokens (web → gateway)', () => {
  it('verifies audience, expiry and signature', () => {
    const tok = signInternalToken({ aud: 'backup_list', orgId: 'org_1', hostId: 'hst_1', path: '/' });
    expect(verifyInternalToken(tok, 'backup_list')?.hostId).toBe('hst_1');
    expect(verifyInternalToken(tok, 'other')).toBeNull();
    expect(verifyInternalToken(`${tok}x`, 'backup_list')).toBeNull();
    const old = signInternalToken({ aud: 'backup_list', orgId: 'o', hostId: 'h', exp: Date.now() - 1 });
    expect(verifyInternalToken(old, 'backup_list')).toBeNull();
    const [body, sig] = tok.split('.');
    const forged = `${Buffer.from(JSON.stringify({ aud: 'backup_list', orgId: 'org_2', hostId: 'hst_1', exp: Date.now() + 9000 })).toString('base64url')}.${sig}`;
    expect(body).toBeTruthy();
    expect(verifyInternalToken(forged, 'backup_list')).toBeNull();
  });
});

describe('browseBackup', () => {
  it('admins browse any machine; entries get full paths, folders first, junk dropped', async () => {
    const top = await restores.browseBackup(o.ctx.admin, o.machineIds.member as string, backupId);
    expect(top).toEqual({
      path: '/',
      parent: null,
      entries: [{ name: 'C:', type: 'dir', size: 0, modifiedAt: null, path: 'C:\\' }],
    });
    const users = await restores.browseBackup(o.ctx.admin, o.machineIds.member as string, backupId, 'C:\\Users\\');
    expect(users.parent).toBe('C:\\');
    expect(users.entries.map((e) => [e.name, e.path])).toEqual([
      ['lan', 'C:\\Users\\lan'],
      ['zeta.txt', 'C:\\Users\\zeta.txt'],
    ]);
    expect(calls[1]).toMatchObject({ orgId: o.orgId, location: `mock://ref/${backupId}`, path: 'C:\\Users' });
  });

  it('the machine user may browse their own machine; other members get NOT_FOUND, support FORBIDDEN', async () => {
    await expect(restores.browseBackup(o.ctx.member, o.machineIds.member as string, backupId)).resolves.toBeTruthy();
    await expectCode(restores.browseBackup(o.ctx.member2, o.machineIds.member as string, backupId), 'NOT_FOUND');
    await expectCode(
      restores.browseBackup(o.ctx.support, o.machineIds.member as string, backupId),
      'FORBIDDEN',
      'restore_owner_or_admin',
    );
  });

  it('tenancy, wrong machine/backup pairs, failed backups and host errors', async () => {
    await expectCode(restores.browseBackup(other.ctx.admin, o.machineIds.member as string, backupId), 'NOT_FOUND');
    await expectCode(restores.browseBackup(o.ctx.admin, o.machineIds.owner as string, backupId), 'NOT_FOUND');
    await expectCode(
      restores.browseBackup(o.ctx.admin, o.machineIds.member as string, failedBackupId),
      'CONFLICT',
      'backup_not_restorable',
    );
    const e = await expectCode(
      restores.browseBackup(o.ctx.admin, o.machineIds.member as string, backupId, 'D:\\Gone'),
      'NOT_FOUND',
      'backup_missing',
    );
    expect(e.details?.errorCode).toBe('NOT_FOUND');
    await expectCode(restores.browseBackup(o.ctx.admin, o.machineIds.member as string, backupId, 'a\0b'), 'VALIDATION');
  });

  it('the default transport reports an unreachable gateway with a stable reason', async () => {
    setBackupBrowser(null);
    const prev = process.env.GATEWAY_URL;
    process.env.GATEWAY_URL = 'http://127.0.0.1:9';
    try {
      await expectCode(
        restores.browseBackup(o.ctx.admin, o.machineIds.member as string, backupId),
        'CONFLICT',
        'gateway_unreachable',
      );
    } finally {
      if (prev === undefined) delete process.env.GATEWAY_URL;
      else process.env.GATEWAY_URL = prev;
      setBackupBrowser(async (req) => {
        calls.push(req);
        return { path: req.path, entries: [] };
      });
    }
  });
});

describe('restoreFile', () => {
  it('queues a restore_file job into a dated folder, audited, visible through listJobs', async () => {
    const r = await restores.restoreFile(o.ctx.member, o.machineIds.member as string, {
      backupId,
      path: 'C:\\Users\\lan\\Documents\\Báo cáo.xlsx',
    });
    expect(r.folderName).toMatch(/^Đã khôi phục \d{2}-\d{2}-\d{4} \d{2}-\d{2}$/);
    const job = await one<{ type: string; payload: Record<string, unknown>; hostId: string; batchId: string }>(
      t.db,
      sql`select type, payload, host_id as "hostId", batch_id as "batchId" from jobs where id = ${r.jobId}`,
    );
    expect(job).toMatchObject({ type: 'restore_file', hostId: o.hostIds[0], batchId: r.batchId });
    expect(job?.payload).toMatchObject({
      path: 'C:\\Users\\lan\\Documents\\Báo cáo.xlsx',
      location: `mock://ref/${backupId}`,
      folderName: r.folderName,
    });
    const page = await machines.listJobs(o.ctx.member, { batchId: r.batchId });
    expect(page.items[0]).toMatchObject({ id: r.jobId, type: 'restore_file', status: 'queued', errorCode: null });
    const a = (await auditRows(t.db, o.orgId, 'backup.restore_file')).at(-1);
    expect(a).toMatchObject({ targetId: o.machineIds.member, result: 'ok' });
    expect(a?.meta).toMatchObject({ byOwner: true, backupId, jobId: r.jobId });
  });

  it('refuses the backup root, stopped machines and people without rights', async () => {
    await expectCode(
      restores.restoreFile(o.ctx.admin, o.machineIds.member as string, { backupId, path: 'C:\\' }),
      'VALIDATION',
      'backup_path_invalid',
    );
    await expectCode(
      restores.restoreFile(o.ctx.member2, o.machineIds.member as string, { backupId, path: 'C:\\a.txt' }),
      'NOT_FOUND',
    );
    await expectCode(
      restores.restoreFile(o.ctx.member, o.machineIds.owner as string, { backupId: ownerBackupId, path: 'C:\\a.txt' }),
      'NOT_FOUND',
    );
    await t.db.execute(sql`update machines set status = 'stopped' where id = ${o.machineIds.owner as string}`);
    await expectCode(
      restores.restoreFile(o.ctx.owner, o.machineIds.owner as string, { backupId: ownerBackupId, path: 'C:\\a.txt' }),
      'CONFLICT',
      'machine_stopped',
    );
    await t.db.execute(sql`update machines set status = 'running' where id = ${o.machineIds.owner as string}`);
  });
});

describe('restoreMachine', () => {
  it('members (even the machine user) and support cannot restore a whole machine', async () => {
    await expectCode(
      restores.restoreMachine(o.ctx.member, o.machineIds.member as string, {
        backupId,
        mode: 'in_place',
        confirmName: 'Máy của Lan',
      }),
      'FORBIDDEN',
      'restore_machine_admin_only',
    );
    await expectCode(
      restores.restoreMachine(o.ctx.member2, o.machineIds.member as string, {
        backupId,
        mode: 'in_place',
        confirmName: 'x',
      }),
      'NOT_FOUND',
    );
    await expectCode(
      restores.restoreMachine(o.ctx.support, o.machineIds.member as string, {
        backupId,
        mode: 'copy',
        hostId: o.hostIds[0] as string,
      }),
      'FORBIDDEN',
    );
  });

  it('in place needs the typed name, queues one restore_vm job and refuses a second one while it runs', async () => {
    await expectCode(
      restores.restoreMachine(o.ctx.admin, o.machineIds.owner as string, {
        backupId: ownerBackupId,
        mode: 'in_place',
        confirmName: 'Máy của Lam',
      }),
      'VALIDATION',
      'confirm_name',
    );
    const r = await restores.restoreMachine(o.ctx.admin, o.machineIds.owner as string, {
      backupId: ownerBackupId,
      mode: 'in_place',
      confirmName: '  Máy của Minh ',
    });
    expect(r.machineId).toBe(o.machineIds.owner);
    const job = await one<{ type: string; payload: Record<string, unknown> }>(
      t.db,
      sql`select type, payload from jobs where id = ${r.jobId}`,
    );
    expect(job).toMatchObject({ type: 'restore_vm', payload: { mode: 'in_place', backupId: ownerBackupId } });
    await expectCode(
      restores.restoreMachine(o.ctx.admin, o.machineIds.owner as string, {
        backupId: ownerBackupId,
        mode: 'in_place',
        confirmName: 'Máy của Minh',
      }),
      'CONFLICT',
      'restore_in_progress',
    );
    expect((await auditRows(t.db, o.orgId, 'backup.restore_vm')).at(-1)).toMatchObject({
      result: 'warn',
      targetId: o.machineIds.owner,
    });
    // The host reports: failed while opening the archive → machine untouched; then a retry succeeds.
    await machines.updateJobFromHost(t.db, o.hostIds[0] as string, {
      jobId: r.jobId,
      status: 'failed',
      progress: 5,
      step: 'opening_backup',
      error: 'archive not found on this server',
      errorCode: 'NOT_FOUND',
    });
    const st = await one<{ status: string }>(
      t.db,
      sql`select status from machines where id = ${o.machineIds.owner as string}`,
    );
    expect(st?.status).toBe('running');
    const failed = await machines.listJobs(o.ctx.admin, { batchId: r.batchId });
    expect(failed.items[0]).toMatchObject({ status: 'failed', errorCode: 'NOT_FOUND' });
    const again = await restores.restoreMachine(o.ctx.admin, o.machineIds.owner as string, {
      backupId: ownerBackupId,
      mode: 'in_place',
      confirmName: 'Máy của Minh',
    });
    await machines.updateJobFromHost(t.db, o.hostIds[0] as string, {
      jobId: again.jobId,
      status: 'failed',
      progress: 60,
      step: 'replacing_disk',
      error: 'qmrestore failed',
      errorCode: 'HYPERVISOR_ERROR',
    });
    expect(
      (await one<{ status: string }>(t.db, sql`select status from machines where id = ${o.machineIds.owner as string}`))
        ?.status,
    ).toBe('error');
    const third = await restores.restoreMachine(o.ctx.admin, o.machineIds.owner as string, {
      backupId: ownerBackupId,
      mode: 'in_place',
      confirmName: 'Máy của Minh',
    });
    await machines.updateJobFromHost(t.db, o.hostIds[0] as string, {
      jobId: third.jobId,
      status: 'succeeded',
      progress: 100,
      step: 'done',
      result: { externalRef: 'vm-restored-1' },
    });
    const m = await one<{ status: string; externalRef: string }>(
      t.db,
      sql`select status, external_ref as "externalRef" from machines where id = ${o.machineIds.owner as string}`,
    );
    expect(m).toEqual({ status: 'running', externalRef: 'vm-restored-1' });
  });

  it('as a copy: capacity-checked new machine (creating) that becomes running when the job succeeds', async () => {
    const small = await createHost(t.db, o.orgId, { name: 'Tiny', ramMb: 2048, diskGb: 100, diskUsedGb: 90 });
    const targets = await restores.restoreTargets(o.ctx.admin, o.machineIds.member as string, backupId);
    expect(targets[0]).toMatchObject({ hostId: o.hostIds[0], holdsBackup: true, fits: true });
    expect(targets.find((x) => x.hostId === small.hostId)).toMatchObject({ fits: false, holdsBackup: false });
    await expectCode(
      restores.restoreMachine(o.ctx.admin, o.machineIds.member as string, {
        backupId,
        mode: 'copy',
        hostId: small.hostId,
      }),
      'CAPACITY',
    );
    await expectCode(
      restores.restoreMachine(o.ctx.admin, o.machineIds.member as string, {
        backupId,
        mode: 'copy',
        hostId: other.hostIds[0] as string,
      }),
      'NOT_FOUND',
    );
    const r = await restores.restoreMachine(o.ctx.admin, o.machineIds.member as string, {
      backupId,
      mode: 'copy',
      hostId: o.hostIds[0] as string,
    });
    expect(r.machineId).not.toBe(o.machineIds.member);
    const m = await machines.getMachine(o.ctx.admin, r.machineId);
    expect(m).toMatchObject({
      name: 'Máy của Lan (khôi phục)',
      status: 'creating',
      kind: 'employee',
      owner: { userId: o.member.userId },
    });
    await machines.updateJobFromHost(t.db, o.hostIds[0] as string, {
      jobId: r.jobId,
      status: 'succeeded',
      progress: 100,
      step: 'done',
      result: { externalRef: 'vm-copy-9' },
    });
    expect((await machines.getMachine(o.ctx.admin, r.machineId)).status).toBe('running');
    const a = (await auditRows(t.db, o.orgId, 'backup.restore_vm')).at(-1);
    expect(a?.meta).toMatchObject({ mode: 'copy', newMachineId: r.machineId });
    const j = await rows<{ action: string; meta: Record<string, unknown> }>(
      t.db,
      sql`select action, meta from audit_events where org_id = ${o.orgId} and action = 'job.restore_vm' order by id desc limit 1`,
    );
    expect(j[0]?.meta).toMatchObject({ status: 'succeeded' });
  });
});

describe('job error codes', () => {
  it('stores normalised codes; old agents without a code keep null; listJobs exposes errorCode', async () => {
    const run = async (errorCode?: string) => {
      const { jobIds } = await machines.power(o.ctx.admin, [o.machineIds.shared as string], 'restart');
      await machines.updateJobFromHost(t.db, o.hostIds[0] as string, {
        jobId: jobIds[0] as string,
        status: 'failed',
        progress: 20,
        step: 'restarting',
        error: 'boom',
        ...(errorCode ? { errorCode } : {}),
      });
      const j = await one<{ errorCode: string | null }>(
        t.db,
        sql`select error_code as "errorCode" from jobs where id = ${jobIds[0] as string}`,
      );
      return j?.errorCode ?? null;
    };
    expect(await run('TIMEOUT')).toBe('TIMEOUT');
    expect(await run('BRAND_NEW_CODE')).toBe('INTERNAL');
    expect(await run()).toBeNull();
    const audits = await auditRows(t.db, o.orgId, 'job.restart');
    expect(audits.some((x) => (x.meta as { errorCode?: string }).errorCode === 'TIMEOUT')).toBe(true);
  });

  it('backup results keep the archive location so the backup becomes restorable', async () => {
    const { jobIds } = await machines.backupNow(o.ctx.admin, [o.machineIds.shared as string]);
    await machines.updateJobFromHost(t.db, o.hostIds[0] as string, {
      jobId: jobIds[0] as string,
      status: 'succeeded',
      progress: 100,
      step: 'done',
      result: { sizeBytes: 5000, location: 'local:backup/vzdump-qemu-101.vma.zst' },
    });
    const list = await machines.listBackups(o.ctx.admin, o.machineIds.shared as string);
    expect(list[0]).toMatchObject({ status: 'ok', restorable: true, sizeBytes: 5000 });
  });
});

describe('desktop grant modes (live view)', () => {
  it('the agent owner gets control but may ask for view; staff get view and cannot take control', async () => {
    const mid = o.machineIds.agent as string;
    expect((await machines.grantDesktop(o.ctx.member, mid)).mode).toBe('control');
    expect((await machines.grantDesktop(o.ctx.member, mid, { mode: 'view' })).mode).toBe('view');
    expect((await machines.grantDesktop(o.ctx.admin, mid, { mode: 'view' })).mode).toBe('view');
    await expectCode(machines.grantDesktop(o.ctx.admin, mid, { mode: 'control' }), 'FORBIDDEN', 'control_not_allowed');
    await expectCode(machines.grantDesktop(o.ctx.member2, mid, { mode: 'view' }), 'NOT_FOUND');
  });
});
