import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { dnsName, ProxmoxDriver, parseDiskSizeGb, toQemuKeys, upidNode } from '../src/drivers/proxmox';
import { DriverError, type VmSpec } from '../src/drivers/types';
import { FakePve } from './fakes/fake-pve';

const spec = (over: Partial<VmSpec> = {}): VmSpec => ({
  machineId: 'mch_7f3k92qd',
  name: 'Máy của Lan',
  os: 'Ubuntu 24.04',
  vcpu: 4,
  ramMb: 8192,
  diskGb: 120,
  templateRef: '9001',
  kind: 'employee',
  userEmail: 'lan@minhan.vn',
  userName: 'Trần Lan',
  ...over,
});

let pve: FakePve;
let driver: ProxmoxDriver;

beforeEach(async () => {
  pve = new FakePve({ taskPolls: 2 });
  await pve.start();
  driver = new ProxmoxDriver({
    baseUrl: pve.url,
    node: pve.node,
    tokenId: pve.tokenId,
    tokenSecret: pve.tokenSecret,
    pollMs: 1,
    guestAgentTimeoutMs: 2000,
  });
});
afterEach(async () => {
  await pve.stop();
});

describe('Proxmox helpers', () => {
  it('parses UPIDs, disk sizes and key combos', () => {
    expect(upidNode('UPID:pve2:00001F40:0001E240:6763A1B2:qmclone:9001:pc@pve!host:')).toBe('pve2');
    expect(upidNode('nope')).toBeNull();
    expect(parseDiskSizeGb('local-lvm:vm-105-disk-0,size=32G')).toBe(32);
    expect(parseDiskSizeGb('local:105/vm-105-disk-0.qcow2,iothread=1,size=1T')).toBe(1024);
    expect(parseDiskSizeGb('local-lvm:vm-105-disk-0,size=512M')).toBe(0.5);
    expect(parseDiskSizeGb(undefined)).toBeNull();
    expect(toQemuKeys(['Ctrl', 'Alt', 'Delete'])).toBe('ctrl-alt-delete');
    expect(toQemuKeys(['enter'])).toBe('ret');
    expect(toQemuKeys(['win', 'r'])).toBe('meta_l-r');
    expect(() => toQemuKeys(['ctrl', '; rm -rf /'])).toThrow(DriverError);
    expect(dnsName('pc-', 'Máy của Lan Đức')).toBe('pc-may-cua-lan-duc');
    expect(dnsName('pc-', 'mch_7f3k92qd')).toBe('pc-mch-7f3k92qd');
  });
});

describe('ProxmoxDriver against the fake PVE API', () => {
  it('authenticates with the API token header and reads version, capacity and CPU', async () => {
    expect(await driver.describeOs()).toBe('Proxmox VE 8.2.4');
    const cap = await driver.capacity();
    expect(cap).toMatchObject({ cpuCores: 32, ramMb: 131072, diskGb: 4000 });
    expect(cap.diskUsedGb).toBeGreaterThan(100);
    expect(await driver.cpuPct()).toBe(7.3);
  });

  it('maps a bad token to DENIED', async () => {
    const bad = new ProxmoxDriver({
      baseUrl: pve.url,
      node: pve.node,
      tokenId: pve.tokenId,
      tokenSecret: 'wrong',
      pollMs: 1,
    });
    await expect(bad.capacity()).rejects.toMatchObject({ code: 'DENIED' });
  });

  it('provisions: clone template → config → grow disk → start → guest agent → add user', async () => {
    const steps: string[] = [];
    const res = await driver.createVm(spec(), (s) => steps.push(s));
    expect(steps).toEqual(['reserve_resources', 'create_disk', 'boot_install_connector', 'create_user']);
    expect(res.externalRef).toBe('100');
    expect(res.ip).toBe('10.10.0.110');
    const vm = pve.vms.get(100);
    expect(vm).toMatchObject({ name: 'pc-mch-7f3k92qd', status: 'running' });
    expect(vm?.config).toMatchObject({ cores: 4, memory: 8192, scsi0: 'local-lvm:vm-100-disk-0,size=120G' });

    const clone = pve.requests.find((r) => r.path.endsWith('/qemu/9001/clone'));
    expect(clone).toMatchObject({
      method: 'POST',
      params: { newid: '100', name: 'pc-mch-7f3k92qd', full: '1', storage: 'local-lvm' },
    });
    const resize = pve.requests.find((r) => r.path.endsWith('/qemu/100/resize'));
    expect(resize).toMatchObject({ method: 'PUT', params: { disk: 'scsi0', size: '120G' } });
    // every async call was polled through the task endpoint until stopped
    const polls = pve.requests.filter((r) => r.path.includes('/tasks/'));
    expect(polls.length).toBeGreaterThanOrEqual(4 * 3);
    expect(polls[0]?.path).toMatch(/^\/nodes\/pve1\/tasks\/UPID%3Apve1%3A/);
    // user account created through the in-guest connector with array-encoded command
    expect(pve.execs).toContainEqual({
      vmid: 100,
      command: ['/usr/local/bin/pc-connector', 'add-user', '--email', 'lan@minhan.vn', '--name', 'Trần Lan'],
    });
    // inventory only reports pc- machines, not templates
    expect(await driver.inventory()).toEqual([{ externalRef: '100', status: 'running', ip: '10.10.0.110' }]);
  });

  it('waits for a slow guest agent and times out when it never answers', async () => {
    await pve.stop();
    pve = new FakePve({ agentDelayMs: 50 });
    await pve.start();
    const d = new ProxmoxDriver({
      baseUrl: pve.url,
      node: pve.node,
      tokenId: pve.tokenId,
      tokenSecret: pve.tokenSecret,
      pollMs: 5,
      guestAgentTimeoutMs: 2000,
    });
    const res = await d.createVm(spec({ userEmail: null }), () => {});
    expect(res.externalRef).toBe('100');
    const slow = new ProxmoxDriver({
      baseUrl: pve.url,
      node: pve.node,
      tokenId: pve.tokenId,
      tokenSecret: pve.tokenSecret,
      pollMs: 5,
      guestAgentTimeoutMs: 1,
    });
    pve.addVm({ vmid: 300, name: 'pc-x', status: 'running', agentReadyAt: Date.now() + 60_000 });
    await expect(slow.waitForGuestAgent('300')).rejects.toMatchObject({ code: 'TIMEOUT' });
  });

  it('fails cleanly when a task fails and removes the half-created VM', async () => {
    // Clone succeeds, the config task fails → VM is deleted again
    let calls = 0;
    const orig = pve.addVm.bind(pve);
    pve.addVm = (v) => {
      const vm = orig(v);
      if (v.vmid === 100) {
        calls++;
        pve.failNextTask = 'unable to apply config: out of memory';
      }
      return vm;
    };
    await expect(driver.createVm(spec(), () => {})).rejects.toThrow(/out of memory/);
    expect(calls).toBe(1);
    expect(pve.vms.has(100)).toBe(false);
  });

  it('rejects provisioning without a template and when capacity is short', async () => {
    await expect(driver.createVm(spec({ templateRef: null }), () => {})).rejects.toMatchObject({ code: 'INVALID' });
    await expect(driver.createVm(spec({ ramMb: 999_999 }), () => {})).rejects.toMatchObject({ code: 'CAPACITY' });
  });

  it('powers, resizes (stop → config → grow → start), backs up and deletes', async () => {
    const { externalRef: ref } = await driver.createVm(spec({ userEmail: null }), () => {});
    await driver.stop(ref);
    expect(pve.vms.get(100)?.status).toBe('stopped');
    expect(pve.requests.find((r) => r.path.endsWith('/status/shutdown'))?.params).toMatchObject({
      timeout: '120',
      forceStop: '1',
    });
    await driver.start(ref);
    await driver.restart(ref);
    expect(pve.vms.get(100)?.status).toBe('running');

    await driver.resize(ref, { vcpu: 8, ramMb: 16384, diskGb: 200 });
    expect(pve.vms.get(100)?.config).toMatchObject({
      cores: 8,
      memory: 16384,
      scsi0: 'local-lvm:vm-100-disk-0,size=200G',
    });
    expect(pve.vms.get(100)?.status).toBe('running');
    await expect(driver.resize(ref, { vcpu: 8, ramMb: 16384, diskGb: 100 })).rejects.toThrow(/only grow/);

    const b = await driver.backup(ref, { offsite: false });
    expect(b).toEqual({
      sizeBytes: 5_368_709_120,
      location: expect.stringMatching(/^local:backup\/vzdump-qemu-100-\d+\.vma\.zst$/),
    });
    expect(pve.requests.find((r) => r.path.endsWith('/vzdump'))?.params).toMatchObject({
      vmid: '100',
      mode: 'snapshot',
      compress: 'zstd',
      storage: 'local',
    });

    await driver.delete(ref);
    expect(pve.vms.has(100)).toBe(false);
    const del = pve.requests.find((r) => r.method === 'DELETE');
    expect(del?.params).toMatchObject({ purge: '1', 'destroy-unreferenced-disks': '1' });
    await driver.delete(ref); // idempotent
  });

  it('runs agent actions through the guest agent and sendkey', async () => {
    const { externalRef: ref } = await driver.createVm(spec({ userEmail: null }), () => {});
    const vm = pve.vms.get(Number(ref));
    if (!vm) throw new Error('vm missing');
    await driver.action(ref, 'write_file', { path: '/home/agent/Documents/a.txt', content: 'xin chào' });
    expect(vm.fs.get('/home/agent/Documents/a.txt')).toBe('xin chào');
    expect(await driver.action(ref, 'read_file', { path: '/home/agent/Documents/a.txt' })).toMatchObject({
      content: 'xin chào',
    });
    const big = 'b'.repeat(70 * 1024);
    await driver.action(ref, 'write_file', { path: '/home/agent/big.txt', content: big });
    expect(vm.fs.get('/home/agent/big.txt')).toBe(big); // streamed through the connector
    const list = (await driver.action(ref, 'list_files', { path: '/home/agent/Documents' })) as {
      entries: { name: string; type: string; size: number }[];
    };
    expect(list.entries).toEqual([
      { name: 'a.txt', type: 'file', size: Buffer.byteLength('xin chào'), modifiedAt: '2024-12-19T00:24:50.500Z' },
    ]);
    await driver.action(ref, 'move_to_trash', { path: '/home/agent/Documents/a.txt' });
    expect(vm.fs.has('/home/agent/Documents/a.txt')).toBe(false);
    await expect(driver.action(ref, 'move_to_trash', { path: '/home/agent/Documents/a.txt' })).rejects.toThrow(
      /No such file/,
    );
    expect(await driver.action(ref, 'run_command', { command: 'echo ok' })).toEqual({
      exitCode: 0,
      stdout: 'ok\n',
      stderr: '',
    });
    await driver.action(ref, 'press_keys', { keys: ['ctrl', 's'] });
    expect(pve.sentKeys).toEqual([{ vmid: 100, key: 'ctrl-s' }]);
    await driver.action(ref, 'open_url', { url: 'https://crm.minhan.vn/?a=1&b=2' });
    expect(pve.execs.at(-1)?.command).toEqual(['xdg-open', 'https://crm.minhan.vn/?a=1&b=2']);
    await driver.action(ref, 'type_text', { text: 'Xin chào' });
    expect(pve.execs.at(-1)).toMatchObject({
      command: ['/usr/local/bin/pc-connector', 'type', '--stdin'],
      input: 'Xin chào',
    });
    expect(await driver.action(ref, 'screenshot', {})).toEqual({ mimeType: 'image/png', data: 'iVBORw0KGgo=' });
    await driver.stop(ref);
    await expect(driver.action(ref, 'screenshot', {})).rejects.toMatchObject({ code: 'NOT_RUNNING' });
  });

  it('uses Windows-safe commands on Windows guests', async () => {
    const { externalRef: ref } = await driver.createVm(
      spec({ templateRef: '9000', os: 'Windows 11', userEmail: null }),
      () => {},
    );
    await driver.action(ref, 'open_url', { url: 'https://x.vn/?a=1&calc' });
    expect(pve.execs.at(-1)?.command).toEqual([
      'rundll32.exe',
      'url.dll,FileProtocolHandler',
      'https://x.vn/?a=1&calc',
    ]);
    await driver.action(ref, 'run_command', { command: 'dir' }).catch(() => undefined);
    expect(pve.execs.at(-1)?.command).toEqual(['cmd.exe', '/d', '/c', 'dir']);
  });

  it('validates vmids before building URLs', async () => {
    await expect(driver.start('100/../../access')).rejects.toMatchObject({ code: 'INVALID' });
  });
});
