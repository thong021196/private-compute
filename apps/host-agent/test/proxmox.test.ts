import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { dnsName, ProxmoxDriver, parseDiskSizeGb, upidNode } from '../src/drivers/proxmox';
import type { VmSpec } from '../src/drivers/types';
import { FakePve } from './fakes/fake-pve';

const account = { username: 'pc', password: 'A1-long-enough-password' };
const spec = (over: Partial<VmSpec> = {}): VmSpec => ({
  machineId: 'mch_7f3k92qd',
  name: 'Máy của Lan',
  os: 'Ubuntu 24.04',
  vcpu: 4,
  ramMb: 8192,
  diskGb: 120,
  templateRef: '9001',
  account,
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
    expect(steps).toEqual(['reserve_resources', 'create_disk', 'start_computer', 'create_user']);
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
    expect(pve.accounts).toEqual([{ vmid: 100, ...account }]);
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
    const res = await d.createVm(spec(), () => {});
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
    const { externalRef: ref } = await driver.createVm(spec(), () => {});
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

    const b = await driver.backup(ref);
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

  it('passes what an AI agent does on to the service inside an Ubuntu computer, whatever its size or language', async () => {
    const { externalRef: ref } = await driver.createVm(spec(), () => {});
    pve.onAction = (_tool, args) => ({ echo: args });
    for (const text of ['Xin chào', 'ộ'.repeat(70 * 1024)])
      expect(await driver.action(ref, 'type_text', { text })).toEqual({ echo: { text } });
    expect(pve.actions.map((a) => a.tool)).toEqual(['type_text', 'type_text']);
    await driver.stop(ref);
    await expect(driver.action(ref, 'screenshot', {})).rejects.toMatchObject({ code: 'NOT_RUNNING' });
  });

  it('sets up a Windows computer with PowerShell and keeps AI agents to Ubuntu', async () => {
    const sent: { script: string; input: string }[] = [];
    pve.powershell = (script, input) => {
      sent.push({ script, input });
      return '';
    };
    const { externalRef: ref } = await driver.createVm(spec({ templateRef: '9000', os: 'Windows 11' }), () => {});
    expect(sent).toHaveLength(1);
    expect(sent[0]?.script).toContain('New-LocalUser');
    expect(sent[0]?.script).not.toContain(account.password);
    expect(JSON.parse(sent[0]?.input ?? '')).toEqual(account);
    await expect(driver.action(ref, 'screenshot', {})).rejects.toMatchObject({ code: 'UNSUPPORTED' });
  });

  it('offers the templates that new computers can be made from', async () => {
    pve.addVm({ vmid: 9002, name: 'no-guest-agent', template: true });
    expect(await driver.templates()).toEqual([
      { ref: '9000', name: 'tpl-win11', os: 'Windows 11', apps: '' },
      { ref: '9001', name: 'tpl-ubuntu', os: 'Ubuntu', apps: 'Chrome, LibreOffice' },
    ]);
  });

  it('validates vmids before building URLs', async () => {
    await expect(driver.start('100/../../access')).rejects.toMatchObject({ code: 'INVALID' });
  });
});
