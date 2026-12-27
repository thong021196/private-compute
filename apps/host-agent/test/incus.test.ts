import net from 'node:net';
import os from 'node:os';
import { RDP_PORT } from '@pc/protocol';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { IncusDriver } from '../src/drivers/incus';
import type { VmSpec } from '../src/drivers/types';
import { FakeIncus } from './fakes/fake-incus';

let incus: FakeIncus;
let driver: IncusDriver;
let rdp: net.Server;
const spec: VmSpec = {
  machineId: 'mch_7f3k92qdlm8x1c4z',
  name: 'Máy của Lan',
  os: 'Ubuntu',
  templateRef: 'ubuntu-desktop',
  vcpu: 1,
  ramMb: 3072,
  diskGb: 40,
  account: { username: 'pc', password: 'Pc1-bí-mật' },
};
const NAME = 'pc-mch-7f3k92qdlm8x1c4z';

beforeEach(async () => {
  incus = new FakeIncus();
  await incus.start();
  driver = new IncusDriver({ url: incus.url, cert: '', key: '', ca: '', bootTimeoutMs: 1500 });
  rdp = net.createServer((s) => s.destroy());
  await new Promise<void>((r) => rdp.listen(RDP_PORT, '127.0.0.1', r));
});
afterEach(() => {
  incus.stop();
  rdp.close();
});

describe('Ubuntu server driver', () => {
  it('makes a computer that is limited, separate from the others and has its account', async () => {
    const asked: unknown[] = [];
    incus.guest = (r) => {
      asked.push(r);
      return null;
    };
    const steps: string[] = [];
    incus.slow = 2; // the first computer from a new template takes minutes
    expect(await driver.createVm(spec, (s) => steps.push(s))).toEqual({ externalRef: NAME, ip: '127.0.0.1' });
    expect(steps).toEqual(['reserve_resources', 'create_disk', 'start_computer', 'create_user']);
    expect(asked).toEqual([{ do: 'account', username: 'pc', password: 'Pc1-bí-mật' }]);
    expect(incus.instances.get(NAME)).toMatchObject({
      status: 'Running',
      config: {
        'limits.cpu': '1',
        'limits.memory': '3072MiB',
        'limits.processes': '4000',
        'security.idmap.isolated': 'true',
      },
      devices: {
        root: { path: '/', pool: 'private-compute', size: '40GiB' },
        eth0: {
          network: 'pcbr0',
          'security.port_isolation': 'true',
          'security.mac_filtering': 'true',
          'security.ipv4_filtering': 'true',
        },
      },
    });
    expect(await driver.inventory()).toEqual([{ externalRef: NAME, status: 'running' }]);
    expect(await driver.desktopTarget(NAME)).toEqual({ host: '127.0.0.1', port: RDP_PORT });
  });

  it('asked twice for the same computer: a complete one is kept, an unfinished one is made again', async () => {
    await driver.createVm(spec, () => undefined);
    incus.changes = [];
    expect(await driver.createVm(spec, () => undefined)).toEqual({ externalRef: NAME, ip: '127.0.0.1' });
    expect(incus.changes).toEqual([]);
    delete incus.instances.get(NAME)?.config['user.ready'];
    await driver.createVm(spec, () => undefined);
    expect(incus.changes).toContain(`DELETE /instances/${NAME}`);
    expect(incus.instances.size).toBe(1);
  });

  it('sets space aside: computers together never get more than the disk has', async () => {
    incus.poolGb = 100;
    await driver.createVm(spec, () => undefined);
    await driver.createVm({ ...spec, machineId: 'mch_b' }, () => undefined);
    await expect(driver.createVm({ ...spec, machineId: 'mch_c' }, () => undefined)).rejects.toMatchObject({
      code: 'CAPACITY',
    });
    expect(incus.instances.size).toBe(2);
  });

  it('leaves nothing behind when a computer does not start or the template is missing', async () => {
    rdp.close();
    await expect(driver.createVm(spec, () => undefined)).rejects.toMatchObject({
      code: 'TIMEOUT',
      message: expect.stringContaining('desktop'),
    });
    expect(incus.instances.size).toBe(0);
    incus.failNext = { match: /POST \/instances$/, error: 'image is broken' };
    await expect(driver.createVm(spec, () => undefined)).rejects.toThrow('image is broken');
  });

  it('turns off politely first, by force when that does not work, and does nothing twice', async () => {
    await driver.createVm(spec, () => undefined);
    incus.states = [];
    incus.failNext = { match: /^stop$/, error: 'Failed shutting down instance: context deadline exceeded' };
    await driver.stop(NAME);
    expect(incus.states.map((s) => s.force)).toEqual([false, true]);
    await driver.stop(NAME);
    expect(incus.states).toHaveLength(2);
    await expect(driver.desktopTarget(NAME)).rejects.toMatchObject({ code: 'NOT_RUNNING' });
    await expect(driver.action(NAME, 'screenshot', {})).rejects.toMatchObject({ code: 'NOT_RUNNING' });
    await driver.start(NAME);
    expect(incus.instances.get(NAME)?.status).toBe('Running');
  });

  it('changes the size while it runs and keeps its network; deletes; deleting again is fine', async () => {
    await driver.createVm(spec, () => undefined);
    incus.states = [];
    await driver.resize(NAME, { vcpu: 64, ramMb: 8192, diskGb: 120 });
    const i = incus.instances.get(NAME);
    expect(i?.config).toMatchObject({ 'limits.memory': '8192MiB', 'limits.cpu': String(os.cpus().length) });
    expect(i?.devices).toMatchObject({ root: { size: '120GiB' }, eth0: { 'security.port_isolation': 'true' } });
    expect(incus.states).toEqual([]);
    await driver.delete(NAME);
    await driver.delete(NAME);
    expect(incus.instances.size).toBe(0);
  });

  it('passes AI actions and file backups to the computer, and its refusals back', async () => {
    await driver.createVm(spec, () => undefined);
    const repository = { url: 'https://pc:pass@x/', password: 'p' };
    incus.guest = (r) =>
      r.do === 'action'
        ? { ok: false, code: 'DENIED', error: 'not in your folder' }
        : r.do === 'backup'
          ? { location: 'abc', sizeBytes: 5 }
          : { restoredTo: `/home/pc/${r.folderName}`, bytes: 5, items: 1 };
    await expect(driver.action(NAME, 'read_file', { path: '/etc/shadow' })).rejects.toMatchObject({ code: 'DENIED' });
    expect(await driver.backup(NAME, repository)).toEqual({ location: 'abc', sizeBytes: 5 });
    const what = { location: 'abc', path: '/home/pc/a', folderName: 'Đã khôi phục', repository };
    expect(await driver.restoreFile(NAME, what)).toMatchObject({ restoredTo: '/home/pc/Đã khôi phục' });
    await expect(driver.backup(NAME)).rejects.toMatchObject({ code: 'UNSUPPORTED' });
  });

  it('reports what the server can give away and its template', async () => {
    const c = await driver.capacity();
    expect(c).toMatchObject({ diskGb: 190, diskUsedGb: 6 });
    expect(c.ramMb).toBeLessThan(os.totalmem() / 1024 ** 2 - 1000);
    expect(await driver.templates()).toEqual([
      { ref: 'ubuntu-desktop', name: 'ubuntu-desktop', os: 'Ubuntu', apps: 'Google Chrome' },
    ]);
  });

  it('next to other work it keeps to its share and stands back', async () => {
    const beside = new IncusDriver({
      url: incus.url,
      cert: '',
      key: '',
      ca: '',
      bootTimeoutMs: 1500,
      besideRamMb: 9000,
    });
    expect(await beside.capacity()).toMatchObject({ ramMb: 9000, diskGb: 188 });
  });

  it('never lets a name reach another part of the API', async () => {
    for (const ref of ['../projects/default', 'pc-a/../../x', 'web', 'pc-a?project=default'])
      await expect(driver.start(ref)).rejects.toMatchObject({ code: 'INVALID' });
    expect(incus.changes).toEqual([]);
  });
});
