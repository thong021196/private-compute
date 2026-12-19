import type { BackupResult, Capacity, CreateVmResult, InventoryItem, ToolName } from '@pc/protocol';

export type Platform = 'mock' | 'proxmox' | 'hyperv';

export interface VmSpec {
  machineId: string | null;
  name: string;
  os: string;
  vcpu: number;
  ramMb: number;
  diskGb: number;
  /** Driver-specific template reference: Proxmox template vmid, Hyper-V parent VHDX path, mock template name. */
  templateRef: string | null;
  kind: string;
  userEmail: string | null;
  userName: string | null;
}

export type ProgressFn = (step: string, progress: number) => void;

/** Thrown by drivers for user-facing failures (message is safe to show and to store in jobs.error). */
export class DriverError extends Error {
  constructor(
    public code:
      | 'CAPACITY'
      | 'NOT_FOUND'
      | 'NOT_RUNNING'
      | 'INVALID'
      | 'UNSUPPORTED'
      | 'TIMEOUT'
      | 'BACKEND'
      | 'DENIED',
    message: string,
  ) {
    super(message);
    this.name = 'DriverError';
  }
}

export interface Driver {
  readonly platform: Platform;
  /** Human readable hypervisor OS, sent at registration (e.g. "Proxmox VE 8.2.4"). */
  describeOs(): Promise<string>;
  capacity(): Promise<Capacity>;
  cpuPct(): Promise<number>;
  inventory(): Promise<InventoryItem[]>;
  createVm(spec: VmSpec, onProgress: ProgressFn): Promise<CreateVmResult>;
  start(ref: string): Promise<void>;
  stop(ref: string): Promise<void>;
  restart(ref: string): Promise<void>;
  resize(ref: string, size: { vcpu: number; ramMb: number; diskGb: number }): Promise<void>;
  delete(ref: string): Promise<void>;
  backup(ref: string, opts: { offsite: boolean }): Promise<BackupResult>;
  action(ref: string, tool: ToolName, args: Record<string, unknown>): Promise<unknown>;
  close?(): Promise<void>;
}

export const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const t = setTimeout(resolve, ms);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(t);
        reject(signal.reason);
      },
      { once: true },
    );
  });
