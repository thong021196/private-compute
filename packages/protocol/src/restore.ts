/**
 * Backup restore + stable job error codes (protocol v1, additive).
 *
 * - `restore_file` / `restore_vm` job payloads read by the host agent.
 * - System tools the gateway (never an AI agent) may send in an `action` frame: `backup_list`.
 * - `errorCode` values reported next to the free-text `error` in `job_update` / `action_result`.
 * - Capability flags a host agent announces in `hello.features` so the gateway only sends what it understands.
 */
import { z } from 'zod';
import { repositorySchema } from './repository';

/** Stable, user-translatable failure reasons. The web UI maps each to `errors.job.<CODE>` (EN + VI). */
export const JOB_ERROR_CODES = [
  'CAPACITY',
  'HOST_OFFLINE',
  'TEMPLATE_MISSING',
  'HYPERVISOR_ERROR',
  'TIMEOUT',
  'DISK_FULL',
  'AUTH_FAILED',
  'NOT_FOUND',
  'NOT_RUNNING',
  'INVALID_REQUEST',
  'UNSUPPORTED',
  'PERMISSION_DENIED',
  'INTERNAL',
] as const;
export type JobErrorCode = (typeof JOB_ERROR_CODES)[number];

/**
 * Wire schema: any upper-case token, so an older gateway/core never rejects a frame from a newer agent that
 * reports a code it does not know yet. Receivers normalise with `normalizeJobErrorCode`.
 */
export const errorCodeSchema = z.string().regex(/^[A-Z][A-Z0-9_]{1,39}$/);

export const isJobErrorCode = (v: unknown): v is JobErrorCode =>
  typeof v === 'string' && (JOB_ERROR_CODES as readonly string[]).includes(v);

/** Unknown or missing codes become `INTERNAL` (failed) or null (no code given). */
export function normalizeJobErrorCode(v: unknown): JobErrorCode | null {
  if (v === undefined || v === null || v === '') return null;
  return isJobErrorCode(v) ? v : 'INTERNAL';
}

/** Capability flags sent in `hello.features`. */
export const AGENT_FEATURES = {
  /** Understands `restore_file` and `restore_vm` jobs. */
  restore: 'restore',
  /** Answers the `backup_list` system tool. */
  backupBrowse: 'backup_browse',
  /** Sends `errorCode` with failures. */
  errorCodes: 'error_codes',
  /** Answers `desktop_connect`: carries a computer's screen to the gateway over an outbound connection. */
  desktopRelay: 'desktop_relay',
} as const;
export type AgentFeature = (typeof AGENT_FEATURES)[keyof typeof AGENT_FEATURES];

/** Job types that need the `restore` capability. */
export const RESTORE_JOB_TYPES = ['restore_file', 'restore_vm'] as const;

/** Progress steps of restore jobs (`jobs.step`; i18n `jobs.steps.<key>`). */
export const RESTORE_STEPS = {
  preparing: 'preparing',
  opening_backup: 'opening_backup',
  copying_files: 'copying_files',
  stopping: 'stopping',
  replacing_disk: 'replacing_disk',
  creating_copy: 'creating_copy',
  starting: 'starting',
  done: 'done',
} as const;

const backupLocation = z.string().min(1).max(1000);
/** Path inside a backup, POSIX-style or Windows-style as on the machine (e.g. C:\Users\lan\Documents\a.xlsx). */
const backupPath = z
  .string()
  .min(1)
  .max(4096)
  .refine((p) => !p.includes('\0'), 'path must not contain NUL');

/** Arguments of the `backup_list` system tool (gateway → host `action`). */
export const backupListArgsSchema = z.object({
  location: backupLocation,
  path: backupPath.default('/'),
  backupId: z.string().max(128).optional(),
});
export type BackupListArgs = z.infer<typeof backupListArgsSchema>;

export interface BackupEntry {
  name: string;
  type: 'file' | 'dir' | 'other';
  size: number;
  modifiedAt: string | null;
  /** Full path to pass back for this entry (drivers whose paths are not "parent + name", e.g. Proxmox archives). */
  path?: string;
}
export interface BackupListResult {
  path: string;
  entries: BackupEntry[];
}

/**
 * Arguments of `desktop_connect` (gateway → host): connect to the remote desktop service of `machineRef` and carry it
 * over a new outbound WebSocket to RELAY_PATH. The agent decides the address (from its hypervisor, or this PC); the
 * gateway can only name the machine and the service.
 */
export const desktopConnectArgsSchema = z.object({
  relayId: z.string().regex(/^[A-Za-z0-9_-]{20,64}$/),
  service: z.literal('rdp'),
});
export type DesktopConnectArgs = z.infer<typeof desktopConnectArgsSchema>;
/** Windows Remote Desktop, and xrdp on Ubuntu. */
export const RDP_PORT = 3389;
/** Relay WebSocket on the gateway: `?id=<relayId>`, authenticated with the host token, binary frames only. */
export const RELAY_PATH = '/v1/agent/relay';

/** System tools are reachable only from the gateway's internal API, never from MCP. */
export const SYSTEM_TOOLS = { backup_list: backupListArgsSchema, desktop_connect: desktopConnectArgsSchema } as const;
export type SystemToolName = keyof typeof SYSTEM_TOOLS;
export const isSystemTool = (t: string): t is SystemToolName => Object.hasOwn(SYSTEM_TOOLS, t);

/** `restore_file`: copy one file or folder from a backup into a new folder on the running machine. */
export const restoreFilePayloadSchema = z.looseObject({
  externalRef: z.string().min(1).max(200),
  location: backupLocation,
  path: backupPath,
  /** Folder created next to the original item; never overwrites (the agent adds " (2)", " (3)" …). */
  folderName: z
    .string()
    .min(1)
    .max(120)
    .refine((n) => !/[\\/:*?"<>|\0]/.test(n), 'invalid folder name'),
  backupId: z.string().max(128).optional(),
  repository: repositorySchema.optional(),
});
export type RestoreFilePayload = z.infer<typeof restoreFilePayloadSchema>;

export interface RestoreFileResult {
  restoredTo: string;
  bytes: number;
  items: number;
  [k: string]: unknown;
}

const int = (min: number, max: number, def: number) => z.coerce.number().int().min(min).max(max).catch(def);

/** `restore_vm`: replace the machine's disk in place, or create a new machine from the backup. */
export const restoreVmPayloadSchema = z.looseObject({
  mode: z.enum(['in_place', 'copy']),
  location: backupLocation,
  /** Machine whose backup it is (in place: the machine to replace). */
  sourceRef: z.string().min(1).max(200),
  /** Copy only: the new machine's id and name. */
  machineId: z.string().max(128).nullish().catch(null),
  name: z.string().max(200).catch('restored'),
  vcpu: int(1, 256, 2),
  ramMb: int(256, 4 * 1024 * 1024, 4096),
  diskGb: int(1, 64 * 1024, 80),
  backupId: z.string().max(128).optional(),
});
export type RestoreVmPayload = z.infer<typeof restoreVmPayloadSchema>;

export interface RestoreVmResult {
  externalRef: string;
  ip?: string;
  [k: string]: unknown;
}
