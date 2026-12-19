/**
 * Backup restore on the drivers: mock (real sandbox snapshots), Proxmox (fake PVE: file-restore + qmrestore),
 * executeJob for restore_file / restore_vm, and stable error codes.
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MockDriver } from '../src/drivers/mock';
import { ProxmoxDriver, volumeStorage } from '../src/drivers/proxmox';
import { DriverError, errorCodeOf, type VmSpec } from '../src/drivers/types';
import { executeJob } from '../src/jobs';
import { Sandbox } from '../src/sandbox';
import { FakePve } from './fakes/fake-pve';

const spec = (over: Partial<VmSpec> = {}): VmSpec => ({
  machineId: 'mch_lan',
  name: 'Máy của Lan',
  os: 'Windows 11 Pro',
  vcpu: 2,
  ramMb: 4096,
  diskGb: 80,
  templateRef: null,
  kind: 'employee',
  userEmail: 'lan@minhan.vn',
  userName: 'Trần Lan',
  ...over,
});

describe('errorCodeOf', () => {
  it('maps driver, validation and OS errors to stable codes', () => {
    expect(errorCodeOf(new DriverError('CAPACITY', 'x'))).toBe('CAPACITY');
    expect(errorCodeOf(new DriverError('INVALID', 'x'))).toBe('INVALID_REQUEST');
    expect(errorCodeOf(new DriverError('INVALID', 'no template', 'TEMPLATE_MISSING'))).toBe('TEMPLATE_MISSING');
    expect(errorCodeOf(new DriverError('BACKEND', 'qmclone failed'))).toBe('HYPERVISOR_ERROR');
    expect(errorCodeOf(new DriverError('BACKEND', 'write error: No space left on device'))).toBe('DISK_FULL');
    expect(errorCodeOf(new DriverError('DENIED', 'Proxmox rejected the API token', 'AUTH_FAILED'))).toBe('AUTH_FAILED');
    expect(errorCodeOf(new DriverError('DENIED', 'path escapes the machine'))).toBe('PERMISSION_DENIED');
    expect(errorCodeOf(new DriverError('TIMEOUT', 'x'))).toBe('TIMEOUT');
    expect(errorCodeOf(new DriverError('NOT_RUNNING', 'x'))).toBe('NOT_RUNNING');
    expect(errorCodeOf(Object.assign(new Error('nospc'), { code: 'ENOSPC' }))).toBe('DISK_FULL');
    expect(errorCodeOf({ issues: [] })).toBe('INVALID_REQUEST');
    expect(errorCodeOf(new Error('surprise'))).toBe('INTERNAL');
  });
});

describe('MockDriver: backups are real snapshots that files and machines restore from', () => {
  let dir: string;
  let d: MockDriver;
  let ref: string;
  let sb: Sandbox;
  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pc-restore-'));
    d = new MockDriver({ dataDir: dir, stepMs: 1 });
    ref = (await d.createVm(spec(), () => {})).externalRef;
    sb = new Sandbox(path.join(dir, 'vms', ref));
    await d.action(ref, 'write_file', { path: 'C:\\Users\\agent\\Documents\\Báo cáo.txt', content: 'bản gốc' });
    await d.action(ref, 'write_file', {
      path: 'C:\\Users\\agent\\Documents\\Hợp đồng\\HD-01.txt',
      content: 'hợp đồng',
    });
  });
  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('lists drives and folders inside a backup', async () => {
    const b = await d.backup(ref, { offsite: false });
    expect(b.location).toMatch(/^local:\/\/mock-/);
    const top = await d.listBackupFiles(ref, { location: b.location, path: '/' });
    expect(top.entries.map((e) => [e.name, e.path])).toEqual([
      ['C:', 'C:\\'],
      ['D:', 'D:\\'],
    ]);
    const docs = await d.listBackupFiles(ref, { location: b.location, path: 'C:\\Users\\agent\\Documents' });
    expect(docs.entries.map((e) => [e.name, e.type, e.path])).toEqual([
      ['Báo cáo.txt', 'file', 'C:\\Users\\agent\\Documents\\Báo cáo.txt'],
      ['Hợp đồng', 'dir', 'C:\\Users\\agent\\Documents\\Hợp đồng'],
    ]);
    await expect(d.listBackupFiles(ref, { location: 'local://mock-x/none', path: '/' })).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    await expect(d.listBackupFiles(ref, { location: '../../etc', path: '/' })).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    await expect(
      d.listBackupFiles(ref, { location: b.location, path: 'C:\\Users\\..\\..\\..\\etc' }),
    ).rejects.toBeInstanceOf(DriverError);
  });

  it('restores a file and a folder into "Restored …" folders next to them, never overwriting', async () => {
    const b = await d.backup(ref, { offsite: true });
    await d.action(ref, 'write_file', { path: 'C:\\Users\\agent\\Documents\\Báo cáo.txt', content: 'đã sửa hỏng' });
    const steps: string[] = [];
    const r1 = await d.restoreFile(
      ref,
      {
        location: b.location,
        path: 'C:\\Users\\agent\\Documents\\Báo cáo.txt',
        folderName: 'Đã khôi phục 18-12-2026 23-04',
      },
      (s) => steps.push(s),
    );
    expect(steps).toEqual(['opening_backup', 'copying_files']);
    expect(r1).toEqual({
      restoredTo: 'C:\\Users\\agent\\Documents\\Đã khôi phục 18-12-2026 23-04\\Báo cáo.txt',
      bytes: Buffer.byteLength('bản gốc'),
      items: 1,
    });
    expect((await sb.read(r1.restoredTo)).content).toBe('bản gốc');
    expect((await sb.read('C:\\Users\\agent\\Documents\\Báo cáo.txt')).content).toBe('đã sửa hỏng'); // untouched
    const r2 = await d.restoreFile(
      ref,
      {
        location: b.location,
        path: 'C:\\Users\\agent\\Documents\\Hợp đồng',
        folderName: 'Đã khôi phục 18-12-2026 23-04',
      },
      () => {},
    );
    expect(r2.restoredTo).toBe('C:\\Users\\agent\\Documents\\Đã khôi phục 18-12-2026 23-04 (2)\\Hợp đồng');
    expect(r2.items).toBe(2);
    expect((await sb.read(`${r2.restoredTo}\\HD-01.txt`)).content).toBe('hợp đồng');
    await expect(
      d.restoreFile(ref, { location: b.location, path: 'C:\\Users\\agent\\Gone.txt', folderName: 'x' }, () => {}),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await d.stop(ref);
    await expect(
      d.restoreFile(
        ref,
        { location: b.location, path: 'C:\\Users\\agent\\Documents\\Báo cáo.txt', folderName: 'x' },
        () => {},
      ),
    ).rejects.toMatchObject({ code: 'NOT_RUNNING' });
  });

  it('restores the whole machine in place (disk replaced, running again) and as a new copy', async () => {
    const b = await d.backup(ref, { offsite: false });
    await d.action(ref, 'write_file', { path: 'C:\\Users\\agent\\Documents\\Báo cáo.txt', content: 'ransomware' });
    await d.action(ref, 'write_file', { path: 'C:\\Users\\agent\\Desktop\\README-ENCRYPTED.txt', content: 'pay' });
    const steps: string[] = [];
    const inPlace = await d.restoreVm(
      {
        mode: 'in_place',
        location: b.location,
        sourceRef: ref,
        machineId: 'mch_lan',
        name: 'x',
        vcpu: 2,
        ramMb: 4096,
        diskGb: 80,
      },
      (s) => steps.push(s),
    );
    expect(inPlace.externalRef).toBe(ref);
    expect(steps).toEqual(['opening_backup', 'stopping', 'replacing_disk', 'starting']);
    expect((await sb.read('C:\\Users\\agent\\Documents\\Báo cáo.txt')).content).toBe('bản gốc');
    await expect(sb.read('C:\\Users\\agent\\Desktop\\README-ENCRYPTED.txt')).rejects.toBeTruthy();
    expect((await d.inventory()).find((v) => v.externalRef === ref)?.status).toBe('running');

    const copy = await d.restoreVm(
      {
        mode: 'copy',
        location: b.location,
        sourceRef: ref,
        machineId: 'mch_copy',
        name: 'Máy của Lan (khôi phục)',
        vcpu: 2,
        ramMb: 4096,
        diskGb: 80,
      },
      () => {},
    );
    expect(copy.externalRef).not.toBe(ref);
    const copySb = new Sandbox(path.join(dir, 'vms', copy.externalRef));
    expect((await copySb.read('C:\\Users\\agent\\Documents\\Hợp đồng\\HD-01.txt')).content).toBe('hợp đồng');
    expect((await d.inventory()).map((v) => v.externalRef)).toEqual(expect.arrayContaining([ref, copy.externalRef]));
    const tiny = new MockDriver({ dataDir: dir, stepMs: 1, capacity: { ramMb: 8192 } });
    await expect(
      tiny.restoreVm(
        {
          mode: 'copy',
          location: b.location,
          sourceRef: ref,
          machineId: 'm',
          name: 'n',
          vcpu: 2,
          ramMb: 4096,
          diskGb: 80,
        },
        () => {},
      ),
    ).rejects.toMatchObject({ code: 'CAPACITY' });
  });

  it('executeJob runs restore_file / restore_vm and reports errorCode on failure', async () => {
    const b = await d.backup(ref, { offsite: false });
    const run = async (type: 'restore_file' | 'restore_vm', payload: Record<string, unknown>) => {
      const updates: { status: string; step: string; result?: Record<string, unknown>; errorCode?: string }[] = [];
      await executeJob(d, { id: `job_${type}`, type, machineId: 'mch_lan', payload }, (u) => updates.push(u));
      return updates;
    };
    const f = await run('restore_file', {
      externalRef: ref,
      location: b.location,
      path: 'C:\\Users\\agent\\Documents\\Báo cáo.txt',
      folderName: 'Restored 2026-12-18 23-04',
    });
    expect(f.map((u) => u.step)).toEqual(['preparing', 'opening_backup', 'copying_files', 'done']);
    expect(f.at(-1)).toMatchObject({
      status: 'succeeded',
      result: { restoredTo: expect.stringContaining('Restored') },
    });
    const v = await run('restore_vm', {
      mode: 'copy',
      location: b.location,
      sourceRef: ref,
      name: 'Copy',
      vcpu: 2,
      ramMb: 4096,
      diskGb: 80,
    });
    expect(v.at(-1)).toMatchObject({
      status: 'succeeded',
      result: { externalRef: expect.stringMatching(/^mock-/), mode: 'copy' },
    });
    const missing = await run('restore_vm', { mode: 'in_place', location: 'local://mock-9-aaaaaa/x', sourceRef: ref });
    expect(missing.at(-1)).toMatchObject({ status: 'failed', step: 'opening_backup', errorCode: 'NOT_FOUND' });
    const bad = await run('restore_file', {
      externalRef: ref,
      location: b.location,
      path: 'C:\\a',
      folderName: '..\\evil',
    });
    expect(bad.at(-1)).toMatchObject({ status: 'failed', errorCode: 'INVALID_REQUEST' });
    const cap = await executeJob(
      new MockDriver({ dataDir: dir, stepMs: 1, capacity: { ramMb: 1024 } }),
      { id: 'job_cap', type: 'create_vm', machineId: 'm', payload: { name: 'x', ramMb: 4096 } },
      (u) => {
        if (u.status === 'failed') expect(u.errorCode).toBe('CAPACITY');
      },
    );
    expect(cap).toBeUndefined();
  });
});

describe('ProxmoxDriver restore (fake PVE)', () => {
  let pve: FakePve;
  let driver: ProxmoxDriver;
  beforeEach(async () => {
    pve = new FakePve({ taskPolls: 1 });
    await pve.start();
    driver = new ProxmoxDriver({
      baseUrl: pve.url,
      node: pve.node,
      tokenId: pve.tokenId,
      tokenSecret: pve.tokenSecret,
      backupStorage: 'pbs',
      pollMs: 1,
      guestAgentTimeoutMs: 2000,
    });
  });
  afterEach(async () => {
    await pve.stop();
  });

  async function vmWithBackup() {
    const vm = pve.addVm({ vmid: 120, name: 'pc-mch-lan', status: 'running', agentReadyAt: 0 });
    vm.fs.set('/home/lan/Documents/report.txt', 'bản gốc');
    vm.fs.set('/home/lan/Documents/contracts/c1.txt', 'hợp đồng 1');
    const b = await driver.backup('120', { offsite: false });
    return { vm, location: b.location };
  }

  it('parses the storage of a volume id', () => {
    expect(volumeStorage('pbs:backup/vm/120/2026-12-18T16:04:00Z')).toBe('pbs');
    expect(() => volumeStorage('../etc/passwd')).toThrow(DriverError);
  });

  it('browses a PBS backup with file-restore/list (base64 file paths)', async () => {
    const { location } = await vmWithBackup();
    expect(location).toMatch(/^pbs:backup\//);
    const top = await driver.listBackupFiles('120', { location, path: '/' });
    expect(top.entries).toEqual([
      {
        name: 'drive-scsi0.img.fidx',
        path: '/drive-scsi0.img.fidx',
        type: 'dir',
        size: 0,
        modifiedAt: expect.any(String),
      },
    ]);
    const docs = await driver.listBackupFiles('120', {
      location,
      path: '/drive-scsi0.img.fidx/part/1/home/lan/Documents',
    });
    expect(docs.entries.map((e) => [e.name, e.type])).toEqual([
      ['report.txt', 'file'],
      ['contracts', 'dir'],
    ]);
    const req = pve.requests.find(
      (r) => r.path.endsWith('/file-restore/list') && r.params.filepath !== Buffer.from('/').toString('base64'),
    );
    expect(Buffer.from(String(req?.params.filepath), 'base64').toString()).toBe(
      '/drive-scsi0.img.fidx/part/1/home/lan/Documents',
    );
    expect(req?.params.volume).toBe(location);
  });

  it('reports UNSUPPORTED for archives on plain storage (single files need Proxmox Backup Server)', async () => {
    pve.backups.push({
      volid: 'local:backup/vzdump-qemu-120-1.vma.zst',
      size: 1,
      ctime: 1,
      vmid: 120,
      format: 'vma.zst',
      content: 'backup',
    });
    const e = await driver
      .listBackupFiles('120', { location: 'local:backup/vzdump-qemu-120-1.vma.zst', path: '/' })
      .catch((x: unknown) => x);
    expect(e).toMatchObject({ code: 'UNSUPPORTED' });
    expect(errorCodeOf(e)).toBe('UNSUPPORTED');
  });

  it('restores a folder into the running guest through the connector (chunked archive, never overwrites)', async () => {
    const { vm, location } = await vmWithBackup();
    vm.fs.set('/home/lan/Documents/contracts/c1.txt', 'hỏng');
    const steps: string[] = [];
    const src = '/drive-scsi0.img.fidx/part/1/home/lan/Documents/contracts';
    const r = await driver.restoreFile('120', { location, path: src, folderName: 'Restored 2026-12-18 23-04' }, (s) =>
      steps.push(s),
    );
    expect(r).toMatchObject({ restoredTo: '/home/lan/Documents/Restored 2026-12-18 23-04/contracts', items: 1 });
    expect(vm.fs.get('/home/lan/Documents/Restored 2026-12-18 23-04/contracts/c1.txt')).toBe('hợp đồng 1');
    expect(vm.fs.get('/home/lan/Documents/contracts/c1.txt')).toBe('hỏng');
    expect(steps[0]).toBe('opening_backup');
    expect(pve.execs.some((e) => e.command.includes('append-file'))).toBe(true);
    const restore = pve.execs.find((e) => e.command.includes('restore-archive'));
    expect(restore?.command).toEqual(
      expect.arrayContaining(['--source', src, '--folder', 'Restored 2026-12-18 23-04']),
    );
    const again = await driver.restoreFile(
      '120',
      { location, path: src, folderName: 'Restored 2026-12-18 23-04' },
      () => {},
    );
    expect(again.restoredTo).toBe('/home/lan/Documents/Restored 2026-12-18 23-04 (2)/contracts');
    vm.status = 'stopped';
    await expect(driver.restoreFile('120', { location, path: src, folderName: 'x' }, () => {})).rejects.toMatchObject({
      code: 'NOT_RUNNING',
    });
  });

  it('restores the whole VM in place with POST /nodes/{node}/qemu archive + force=1', async () => {
    const { vm, location } = await vmWithBackup();
    vm.fs.set('/home/lan/Documents/report.txt', 'encrypted!!');
    const steps: string[] = [];
    const r = await driver.restoreVm(
      {
        mode: 'in_place',
        location,
        sourceRef: '120',
        machineId: 'mch_lan',
        name: 'Lan',
        vcpu: 2,
        ramMb: 4096,
        diskGb: 32,
      },
      (s) => steps.push(s),
    );
    expect(r.externalRef).toBe('120');
    expect(steps).toEqual(['opening_backup', 'stopping', 'replacing_disk', 'starting']);
    expect(pve.restores).toEqual([{ vmid: 120, archive: location, force: true, unique: false }]);
    expect(pve.vms.get(120)?.fs.get('/home/lan/Documents/report.txt')).toBe('bản gốc');
    expect(pve.vms.get(120)?.status).toBe('running');
    const stop = pve.requests.findIndex((q) => q.path === '/nodes/pve1/qemu/120/status/stop');
    const restore = pve.requests.findIndex((q) => q.path === '/nodes/pve1/qemu' && q.method === 'POST');
    expect(stop).toBeGreaterThan(-1);
    expect(restore).toBeGreaterThan(stop);
  });

  it('restores as a new copy (next vmid, unique MAC, provisioned name) and cleans up on failure', async () => {
    const { location } = await vmWithBackup();
    const r = await driver.restoreVm(
      {
        mode: 'copy',
        location,
        sourceRef: '120',
        machineId: 'mch_copy1',
        name: 'Copy',
        vcpu: 4,
        ramMb: 8192,
        diskGb: 32,
      },
      () => {},
    );
    expect(r.externalRef).not.toBe('120');
    const copy = pve.vms.get(Number(r.externalRef));
    expect(copy).toMatchObject({ name: 'pc-mch-copy1', status: 'running' });
    expect(copy?.config).toMatchObject({ cores: 4, memory: 8192 });
    expect(copy?.fs.get('/home/lan/Documents/report.txt')).toBe('bản gốc');
    expect(pve.restores.at(-1)).toMatchObject({ unique: true, force: false });
    expect((await driver.inventory()).map((v) => v.externalRef)).toContain(r.externalRef);
    await expect(
      driver.restoreVm(
        {
          mode: 'copy',
          location: 'pbs:backup/missing',
          sourceRef: '120',
          machineId: 'm',
          name: 'n',
          vcpu: 2,
          ramMb: 4096,
          diskGb: 32,
        },
        () => {},
      ),
    ).rejects.toBeInstanceOf(DriverError);
  });

  it('maps a rejected API token to AUTH_FAILED and a missing template to TEMPLATE_MISSING', async () => {
    const bad = new ProxmoxDriver({
      baseUrl: pve.url,
      node: pve.node,
      tokenId: pve.tokenId,
      tokenSecret: 'wrong',
      pollMs: 1,
    });
    expect(errorCodeOf(await bad.describeOs().catch((e: unknown) => e))).toBe('AUTH_FAILED');
    const e = await driver.createVm(spec({ templateRef: '9999', os: 'Ubuntu' }), () => {}).catch((x: unknown) => x);
    expect(errorCodeOf(e)).toBe('TEMPLATE_MISSING');
    const none = await driver.createVm(spec({ templateRef: null }), () => {}).catch((x: unknown) => x);
    expect(errorCodeOf(none)).toBe('TEMPLATE_MISSING');
  });
});
