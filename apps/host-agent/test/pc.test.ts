import { describe, expect, it } from 'vitest';
import { PcDriver, THIS_PC } from '../src/drivers/pc';
import { relayWsUrl } from '../src/relay';

describe('office PC driver', () => {
  const d = new PcDriver({ rdpPort: 3390 });
  it('shares exactly this computer, on loopback, RDP only', async () => {
    expect(await d.inventory()).toEqual([{ externalRef: THIS_PC, status: 'running' }]);
    expect(await d.desktopTarget(THIS_PC, 'rdp')).toEqual({ host: '127.0.0.1', port: 3390 });
    await expect(d.desktopTarget('192.168.1.9', 'rdp')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(d.desktopTarget(THIS_PC, 'ssh')).rejects.toMatchObject({ code: 'UNSUPPORTED' });
  });
  it('runs nothing on the computer and never deletes or creates anything', async () => {
    for (const op of [
      'createVm',
      'start',
      'stop',
      'restart',
      'resize',
      'delete',
      'backup',
      'restoreVm',
      'action',
    ] as const)
      await expect((d[op] as () => Promise<unknown>)()).rejects.toMatchObject({ code: 'UNSUPPORTED' });
  });
  it('reports sane capacity', async () => {
    const c = await d.capacity();
    expect(c.cpuCores).toBeGreaterThan(0);
    expect(c.diskUsedGb).toBeLessThanOrEqual(c.diskGb);
    expect(await d.cpuPct()).toBeLessThanOrEqual(100);
  });
  it('builds the relay address from the server address', () => {
    expect(relayWsUrl('https://gw.example.com/base/', 'a b')).toBe('wss://gw.example.com/base/v1/agent/relay?id=a+b');
  });
});
