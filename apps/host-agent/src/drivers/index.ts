import { HyperVDriver, type HyperVOptions } from './hyperv';
import { IncusDriver, type IncusOptions } from './incus';
import { MockDriver, type MockDriverOptions } from './mock';
import { PcDriver, type PcOptions } from './pc';
import { ProxmoxDriver, type ProxmoxOptions } from './proxmox';
import type { Driver, Platform } from './types';

export * from './types';
export type { HyperVOptions, IncusOptions, MockDriverOptions, PcOptions, ProxmoxOptions };
export { HyperVDriver, IncusDriver, MockDriver, PcDriver, ProxmoxDriver };

export interface DriverConfig {
  mock?: MockDriverOptions;
  proxmox?: ProxmoxOptions;
  hyperv?: Omit<HyperVOptions, 'executor'>;
  incus?: IncusOptions;
  pc?: PcOptions;
}

export const PLATFORMS: readonly Platform[] = ['mock', 'proxmox', 'hyperv', 'incus', 'pc'];

export function createDriver(platform: Platform, cfg: DriverConfig = {}): Driver {
  switch (platform) {
    case 'mock':
      return new MockDriver(cfg.mock);
    case 'proxmox':
      if (!cfg.proxmox)
        throw new Error('Proxmox settings are missing (--pve-url, --pve-node, --pve-token-id, --pve-token-secret)');
      return new ProxmoxDriver(cfg.proxmox);
    case 'hyperv':
      return new HyperVDriver(cfg.hyperv);
    case 'incus':
      if (!cfg.incus) throw new Error('Incus settings are missing (--incus-dir)');
      return new IncusDriver(cfg.incus);
    case 'pc':
      return new PcDriver(cfg.pc);
    default:
      throw new Error(`unknown platform ${String(platform)}`);
  }
}
