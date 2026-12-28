/** An Ubuntu server or VPS shared out among people (platform `incus`): room, sizes, and backups of files only. */
import { sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { agents, computerBackups, hosts, machines, restores } from '../src/index';
import { one, rows } from '../src/lib/sql';
import { runScheduledBackups } from '../src/services/backup-schedule';
import { setBackupBrowser } from '../src/services/restores';
import { createHost, createMachine, createTestDb, type SeededOrg, seedOrg, type TestDb } from '../src/testing';
import { expectCode } from './helpers/expect';

let t: TestDb;
let o: SeededOrg;
beforeAll(async () => {
  t = await createTestDb();
  o = await seedOrg(t.db, { machines: true });
});
afterAll(async () => {
  await t?.drop();
});
afterEach(() => {
  delete process.env.PC_BACKUP_REMOTE;
});

/** 10.5 GB of RAM for computers, like a 12 GB VPS. */
const vps = async (size = {}) =>
  (await createHost(t.db, o.orgId, { platform: 'incus', ramMb: 10752, diskGb: 170, diskUsedGb: 5, ...size })).hostId;
const template = async (os: 'Ubuntu' | 'Windows 11') =>
  (await one<{ id: string }>(t.db, sql`select id from templates where org_id = ${o.orgId} and os = ${os} limit 1`))
    ?.id as string;
const give = async (
  hostId: string,
  size: 'light' | 'basic' | 'small' | 'medium',
  os: 'Ubuntu' | 'Windows 11' = 'Ubuntu',
) =>
  machines.provision(o.ctx.admin, {
    target: { type: 'shared', name: 'Máy', userIds: [o.member.userId] },
    templateId: await template(os),
    size,
    hostId,
  });
const freeOf = async (hostId: string) => (await hosts.getHost(o.ctx.admin, hostId)).diskFreeGb;

describe('room on an Ubuntu server', () => {
  it('is what has not been promised yet, used or not', async () => {
    const h = await vps({ ramMb: 64_000 });
    expect(await freeOf(h)).toBe(170);
    for (const left of [130, 90, 50, 10]) {
      await give(h, 'basic');
      expect(await freeOf(h)).toBe(left);
    }
    await expectCode(give(h, 'basic'), 'CAPACITY');
    // On a server with virtual computers it is what is not written yet.
    const pve = (await createHost(t.db, o.orgId, { platform: 'proxmox', diskGb: 500, diskUsedGb: 100 })).hostId;
    await createMachine(t.db, o.orgId, { name: 'A', kind: 'shared', hostId: pve, diskGb: 80 });
    expect(await freeOf(pve)).toBe(400);
  });

  it('three people fit where only two of the next size would; Windows never gets the smallest', async () => {
    const h = await vps();
    for (let i = 0; i < 3; i++) await give(h, 'basic');
    await expectCode(give(h, 'basic'), 'CAPACITY');
    const big = await vps({ ramMb: 64_000 });
    await expectCode(give(big, 'basic', 'Windows 11'), 'VALIDATION', 'needs_ubuntu');
  });

  it('next to other work there is room for light ones only, and only an Ubuntu server has those', async () => {
    const h = await vps({ ramMb: 10_000, diskGb: 9 });
    await expectCode(give(h, 'basic'), 'CAPACITY');
    for (const left of [5, 1]) {
      await give(h, 'light');
      expect(await freeOf(h)).toBe(left);
    }
    await expectCode(give(h, 'light'), 'CAPACITY');
    await expectCode(give(await vps(), 'light', 'Windows 11'), 'VALIDATION', 'needs_ubuntu');
    const pve = (await createHost(t.db, o.orgId, { platform: 'proxmox', ramMb: 64_000, diskGb: 500 })).hostId;
    await expectCode(give(pve, 'light'), 'VALIDATION', 'needs_ubuntu_server');
  });

  it('an AI agent’s own computer takes the smallest size when only that fits', async () => {
    const h = await vps({ ramMb: 3500 });
    const { agent } = await agents.createAgent(o.ctx.admin, {
      name: 'Trợ lý',
      tool: 'Claude',
      placement: 'new_machine',
      hostId: h,
      ownerUserId: o.owner.userId,
    });
    expect((await machines.getMachine(o.ctx.admin, agent.machine?.id as string)).ramMb).toBe(3072);
  });
});

describe('backups of computers on an Ubuntu server', () => {
  const computer = async (hostId: string, status = 'running') =>
    createMachine(t.db, o.orgId, {
      name: 'Máy của Lan trên VPS',
      kind: 'employee',
      hostId,
      os: 'Ubuntu',
      ownerUserId: o.member.userId,
      status,
    });
  const backupJobs = (id: string) =>
    rows<{ id: string }>(t.db, sql`select id from jobs where machine_id = ${id} and type = 'backup'`);

  it('go file by file to the storage away from the server, every day, while it is on', async () => {
    const h = await vps();
    const [on, off] = [await computer(h), await computer(h, 'stopped')];
    expect((await machines.getMachine(o.ctx.admin, on)).backupMode).toBe('none'); // no storage is set up
    await expectCode(machines.backupNow(o.ctx.admin, [on]), 'VALIDATION', 'not_eligible');
    process.env.PC_BACKUP_REMOTE = 'offsite:files';
    expect((await machines.getMachine(o.ctx.admin, on)).backupMode).toBe('files');
    await runScheduledBackups(t.db); // the nightly copies of whole computers leave them out
    expect(await backupJobs(on)).toHaveLength(0);
    await computerBackups(t.db).start();
    expect(await backupJobs(on)).toHaveLength(1);
    expect(await backupJobs(off)).toHaveLength(0);
    const [job] = await machines.claimJobsForHost(t.db, h, 1);
    const [withPass] = await computerBackups(t.db).addPass(h, [job as NonNullable<typeof job>]);
    expect(withPass?.payload.repository).toMatchObject({ url: expect.stringContaining(`/v1/computer-backups/${on}/`) });
  });

  it('bring files back also to another such computer, but no whole computers', async () => {
    process.env.PC_BACKUP_REMOTE = 'offsite:files';
    const h = await vps();
    const [lost, next] = [await computer(h, 'error'), await computer(await vps())];
    const backupId = 'bak_vps1';
    await t.db.execute(
      sql`insert into backups (id, org_id, machine_id, status, location, finished_at)
          values (${backupId}, ${o.orgId}, ${lost}, 'ok', 'a1b2c3d4', now())`,
    );
    const file = { backupId, path: '/home/pc/Documents' };
    const asked: unknown[] = [];
    setBackupBrowser(async (r) => {
      asked.push(r);
      return { path: r.path, entries: [] };
    });
    await restores.browseBackup(o.ctx.member, lost, backupId);
    setBackupBrowser(null);
    expect(asked).toMatchObject([{ filesOnly: true }]); // read in the storage, not on the server
    await expect(restores.restoreFile(o.ctx.member, lost, { ...file, targetMachineId: next })).resolves.toBeTruthy();
    await expectCode(
      restores.restoreMachine(o.ctx.admin, lost, { mode: 'copy', backupId, hostId: h }),
      'VALIDATION',
      'files_only',
    );
    // Nor is it offered as a place for the copy of a virtual computer.
    const places = await restores.restoreTargets(o.ctx.admin, o.machineIds.member as string);
    expect(places.map((p) => p.hostId)).not.toContain(h);
  });
});
