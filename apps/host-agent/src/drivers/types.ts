import type {
  BackupListResult,
  BackupRepository,
  BackupResult,
  Capacity,
  CreateVmResult,
  InventoryItem,
  JobErrorCode,
  RestoreFileResult,
  RestoreVmResult,
  TemplateItem,
  ToolName,
} from '@pc/protocol';

export type Platform = 'mock' | 'proxmox' | 'hyperv' | 'incus' | 'pc';

export interface GuestAccount {
  username: string;
  password: string;
  /** What the clock shows, e.g. Asia/Ho_Chi_Minh. */
  timeZone?: string;
}

export interface VmSpec {
  machineId: string | null;
  name: string;
  os: string;
  vcpu: number;
  ramMb: number;
  diskGb: number;
  /** `ref` of one of templates(). */
  templateRef: string | null;
  /** The account the person's browser signs in with. */
  account: GuestAccount | null;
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
    /** Additive: explicit stable error code when it is more precise than the mapping from `code`. */
    public errorCode?: JobErrorCode,
  ) {
    super(message);
    this.name = 'DriverError';
  }
}

const DISK_FULL_RE = /no space left|not enough (free )?space|disk (is )?full|ENOSPC|insufficient (disk )?space/i;

/** Stable job error code (JOB_ERROR_CODES) for any failure thrown while running a job or an action. */
export function errorCodeOf(e: unknown): JobErrorCode {
  if (e instanceof DriverError) {
    if (e.errorCode) return e.errorCode;
    switch (e.code) {
      case 'CAPACITY':
        return 'CAPACITY';
      case 'NOT_FOUND':
        return 'NOT_FOUND';
      case 'NOT_RUNNING':
        return 'NOT_RUNNING';
      case 'INVALID':
        return 'INVALID_REQUEST';
      case 'UNSUPPORTED':
        return 'UNSUPPORTED';
      case 'TIMEOUT':
        return 'TIMEOUT';
      case 'DENIED':
        return 'PERMISSION_DENIED';
      case 'BACKEND':
        return DISK_FULL_RE.test(e.message) ? 'DISK_FULL' : 'HYPERVISOR_ERROR';
    }
  }
  if (e && typeof e === 'object' && 'issues' in e) return 'INVALID_REQUEST';
  const code = (e as NodeJS.ErrnoException | null)?.code;
  if (code === 'ENOSPC' || code === 'EDQUOT') return 'DISK_FULL';
  if (code === 'EACCES' || code === 'EPERM') return 'PERMISSION_DENIED';
  if (code === 'ENOENT') return 'NOT_FOUND';
  return 'INTERNAL';
}

export interface RestoreVmInput {
  mode: 'in_place' | 'copy';
  location: string;
  /** In place: the machine to replace. Copy: the machine the backup belongs to. */
  sourceRef: string;
  machineId: string | null;
  name: string;
  vcpu: number;
  ramMb: number;
  diskGb: number;
}

export interface Driver {
  readonly platform: Platform;
  /** Human readable hypervisor OS, sent at registration (e.g. "Proxmox VE 8.2.4"). */
  describeOs(): Promise<string>;
  capacity(): Promise<Capacity>;
  cpuPct(): Promise<number>;
  inventory(): Promise<InventoryItem[]>;
  /** What new computers can be made from. */
  templates(): Promise<TemplateItem[]>;
  createVm(spec: VmSpec, onProgress: ProgressFn): Promise<CreateVmResult>;
  start(ref: string): Promise<void>;
  stop(ref: string): Promise<void>;
  restart(ref: string): Promise<void>;
  resize(ref: string, size: { vcpu: number; ramMb: number; diskGb: number }): Promise<void>;
  delete(ref: string): Promise<void>;
  /** `repository`: where an added computer keeps its file backups. */
  backup(ref: string, repository?: BackupRepository): Promise<BackupResult>;
  /** Lists one folder inside a backup archive (`location` as returned by backup()). '/' lists the drives/roots. */
  listBackupFiles(ref: string, q: { location: string; path: string }): Promise<BackupListResult>;
  /** Copies a file or folder from a backup into `<parent of path>/<folderName>/` on the running machine. */
  restoreFile(
    ref: string,
    input: { location: string; path: string; folderName: string; repository?: BackupRepository },
    onProgress: ProgressFn,
  ): Promise<RestoreFileResult>;
  /** Restores a whole machine from a backup: replace its disk in place, or create a new machine (copy). */
  restoreVm(input: RestoreVmInput, onProgress: ProgressFn): Promise<RestoreVmResult>;
  action(ref: string, tool: ToolName, args: Record<string, unknown>): Promise<unknown>;
  /** Where this machine's remote desktop service listens, as seen from this server. Never taken from the gateway. */
  desktopTarget(ref: string): Promise<{ host: string; port: number }>;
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
