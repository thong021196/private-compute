import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MockDriver } from '../src/drivers/mock';
import { DriverError, type VmSpec } from '../src/drivers/types';
import { crc32, encodePng, rgb565ToRgb } from '../src/png';
import { Sandbox } from '../src/sandbox';

const spec = (over: Partial<VmSpec> = {}): VmSpec => ({
  machineId: 'mch_test1',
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

let dir: string;
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pc-mock-'));
});
afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

describe('MockDriver', () => {
  it('provisions through the five product steps and reports the VM in inventory', async () => {
    const d = new MockDriver({ dataDir: dir, stepMs: 1 });
    const steps: [string, number][] = [];
    const res = await d.createVm(spec(), (s, p) => steps.push([s, p]));
    expect(steps.map((s) => s[0])).toEqual([
      'reserve_resources',
      'create_disk',
      'boot_install_connector',
      'create_user',
    ]);
    expect(res.externalRef).toMatch(/^mock-1-/);
    expect(res.ip).toMatch(/^10\.20\./);
    const inv = await d.inventory();
    expect(inv).toEqual([{ externalRef: res.externalRef, status: 'running', ip: res.ip }]);
    const cap = await d.capacity();
    expect(cap.cpuCores).toBe(32);
    expect(cap.diskUsedGb).toBeGreaterThan(40);
    const cpu = await d.cpuPct();
    expect(cpu).toBeGreaterThanOrEqual(0);
    expect(cpu).toBeLessThanOrEqual(100);
    expect(await d.describeOs()).toMatch(/Mock hypervisor/);
  });

  it('persists VM state across driver restarts', async () => {
    const a = new MockDriver({ dataDir: dir, stepMs: 1 });
    const { externalRef } = await a.createVm(spec(), () => {});
    const b = new MockDriver({ dataDir: dir, stepMs: 1 });
    expect((await b.inventory()).map((v) => v.externalRef)).toEqual([externalRef]);
  });

  it('refuses VMs that do not fit and cleans up after a failed step', async () => {
    const d = new MockDriver({ dataDir: dir, stepMs: 1, capacity: { ramMb: 8192 } });
    await expect(d.createVm(spec({ ramMb: 16384 }), () => {})).rejects.toMatchObject({ code: 'CAPACITY' });
    d.setFailAtStep('boot_install_connector');
    await expect(d.createVm(spec(), () => {})).rejects.toThrow(/simulated failure/);
    expect(await d.inventory()).toEqual([]);
    expect(await fs.readdir(path.join(dir, 'vms'))).toEqual([]);
  });

  it('runs power, resize, backup and delete', async () => {
    const d = new MockDriver({ dataDir: dir, stepMs: 1 });
    const { externalRef: ref } = await d.createVm(spec(), () => {});
    await d.stop(ref);
    expect((await d.inventory())[0]?.status).toBe('stopped');
    await d.start(ref);
    await d.restart(ref);
    expect((await d.inventory())[0]?.status).toBe('running');
    await d.resize(ref, { vcpu: 4, ramMb: 12288, diskGb: 120 });
    await expect(d.resize(ref, { vcpu: 4, ramMb: 12288, diskGb: 60 })).rejects.toThrow(/only grow/);
    const b = await d.backup(ref, { offsite: true });
    expect(b.sizeBytes).toBeGreaterThan(0);
    expect(b.location).toMatch(/^offsite:\/\//);
    await d.delete(ref);
    expect(await d.inventory()).toEqual([]);
    await expect(d.start(ref)).rejects.toBeInstanceOf(DriverError);
  });

  it('executes file actions inside the per-VM sandbox (Windows paths)', async () => {
    const d = new MockDriver({ dataDir: dir, stepMs: 1 });
    const { externalRef: ref } = await d.createVm(spec(), () => {});
    const w = (await d.action(ref, 'write_file', {
      path: 'C:\\Users\\agent\\Documents\\Báo cáo.txt',
      content: 'Doanh thu Q4',
    })) as { bytes: number };
    expect(w.bytes).toBe(Buffer.byteLength('Doanh thu Q4'));
    // drive letters are normalised (c: → C:)
    const l = (await d.action(ref, 'list_files', { path: 'c:/Users/agent/Documents' })) as {
      entries: { name: string }[];
    };
    expect(l.entries.map((e) => e.name)).toEqual(['Báo cáo.txt']);
    const l2 = (await d.action(ref, 'list_files', { path: 'C:\\Users\\agent\\Documents' })) as {
      entries: { name: string; type: string; size: number }[];
    };
    expect(l2.entries.map((e) => e.name)).toEqual(['Báo cáo.txt']);
    const r = (await d.action(ref, 'read_file', { path: 'C:\\Users\\agent\\Documents\\Báo cáo.txt' })) as {
      content: string;
    };
    expect(r.content).toBe('Doanh thu Q4');
    const t = (await d.action(ref, 'move_to_trash', { path: 'C:\\Users\\agent\\Documents\\Báo cáo.txt' })) as {
      trashedAs: string;
    };
    expect(t.trashedAs).toMatch(/Báo cáo\.txt$/);
    await expect(
      d.action(ref, 'read_file', { path: 'C:\\Users\\agent\\Documents\\Báo cáo.txt' }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('never escapes the sandbox (traversal and symlinks)', async () => {
    const d = new MockDriver({ dataDir: dir, stepMs: 1 });
    const { externalRef: ref } = await d.createVm(spec({ os: 'Ubuntu 24.04' }), () => {});
    await fs.writeFile(path.join(dir, 'secret.txt'), 'host secret');
    // ../ resolves to the VM's own root, never above it
    await expect(d.action(ref, 'read_file', { path: '/../../../../secret.txt' })).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    // plant a symlink inside the sandbox pointing outside
    const sbRoot = path.join(dir, 'vms', ref, 'fs');
    await fs.symlink(dir, path.join(sbRoot, 'home', 'agent', 'escape'));
    await expect(d.action(ref, 'read_file', { path: '/home/agent/escape/secret.txt' })).rejects.toMatchObject({
      code: 'DENIED',
    });
    await expect(
      d.action(ref, 'write_file', { path: '/home/agent/escape/new.txt', content: 'x' }),
    ).rejects.toMatchObject({ code: 'DENIED' });
    await expect(fs.access(path.join(dir, 'new.txt'))).rejects.toThrow();
    await expect(d.action(ref, 'read_file', { path: 'relative.txt' })).rejects.toMatchObject({ code: 'INVALID' });
  });

  it('simulates GUI actions, commands and screenshots, and refuses actions on stopped VMs', async () => {
    const d = new MockDriver({ dataDir: dir, stepMs: 1 });
    const { externalRef: ref } = await d.createVm(spec(), () => {});
    expect(await d.action(ref, 'click', { x: 100, y: 200 })).toEqual({ clicked: { x: 100, y: 200, button: 'left' } });
    expect(await d.action(ref, 'type_text', { text: 'xin chào' })).toEqual({ typed: 8 });
    expect(await d.action(ref, 'press_keys', { keys: ['ctrl', 's'] })).toEqual({ pressed: ['ctrl', 's'] });
    expect(await d.action(ref, 'open_url', { url: 'https://crm.minhan.vn' })).toEqual({
      opened: 'https://crm.minhan.vn',
    });
    expect(await d.action(ref, 'run_command', { command: 'echo hello' })).toEqual({
      exitCode: 0,
      stdout: 'hello\n',
      stderr: '',
    });
    expect(((await d.action(ref, 'run_command', { command: 'rm -rf /' })) as { exitCode: number }).exitCode).toBe(127);
    const shot = (await d.action(ref, 'screenshot', {})) as { mimeType: string; data: string };
    expect(shot.mimeType).toBe('image/png');
    const png = Buffer.from(shot.data, 'base64');
    expect(png.subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    expect(png.readUInt32BE(16)).toBe(320);
    await d.stop(ref);
    await expect(d.action(ref, 'screenshot', {})).rejects.toMatchObject({ code: 'NOT_RUNNING' });
  });
});

describe('png', () => {
  it('computes the standard CRC32 and encodes valid chunks', () => {
    expect(crc32(Buffer.from('IEND'))).toBe(0xae426082);
    const png = encodePng(2, 1, new Uint8Array([255, 0, 0, 0, 255, 0]));
    expect(png.subarray(12, 16).toString()).toBe('IHDR');
    expect(png.subarray(-8, -4).toString()).toBe('IEND');
    expect(() => encodePng(2, 2, new Uint8Array(3))).toThrow(/mismatch/);
  });

  it('converts RGB565 to RGB888', () => {
    // pure red 0xF800, pure green 0x07E0, pure blue 0x001F (little endian)
    expect([...rgb565ToRgb(new Uint8Array([0x00, 0xf8, 0xe0, 0x07, 0x1f, 0x00]))]).toEqual([
      255, 0, 0, 0, 255, 0, 0, 0, 255,
    ]);
  });
});

describe('Sandbox', () => {
  it('maps Windows and POSIX paths under the VM root', () => {
    const sb = new Sandbox('/tmp/x');
    expect(sb.map('C:\\Users\\a')).toBe('/tmp/x/fs/C/Users/a');
    expect(sb.map('d:/Share/../Share/b')).toBe('/tmp/x/fs/D/Share/b');
    expect(sb.map('/home/agent/../../etc')).toBe('/tmp/x/fs/etc');
    expect(() => sb.map('\\\\srv\\share')).toThrow(/UNC/);
  });

  it('refuses oversize files', async () => {
    const sb = new Sandbox(path.join(dir, 'sb'));
    await sb.init(['/data']);
    await expect(sb.write('/data/big.txt', 'x'.repeat(1024 * 1024 + 1))).rejects.toMatchObject({ code: 'TOO_LARGE' });
    await fs.writeFile(path.join(dir, 'sb', 'fs', 'data', 'big.bin'), Buffer.alloc(1024 * 1024 + 1));
    await expect(sb.read('/data/big.bin')).rejects.toMatchObject({ code: 'TOO_LARGE' });
    await expect(sb.read('/data')).rejects.toMatchObject({ code: 'NOT_A_FILE' });
    await expect(sb.list('/data/big.bin')).rejects.toMatchObject({ code: 'NOT_A_DIR' });
    await expect(sb.trash('/')).rejects.toMatchObject({ code: 'ESCAPE' });
  });
});
