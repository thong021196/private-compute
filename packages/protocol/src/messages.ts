/**
 * Gateway ⇄ host-agent wire protocol, version 1.
 * Every frame is a single JSON text message `{ v: 1, type, ...fields }`.
 * Unknown or invalid frames make the receiver close the socket with code 4400.
 */
import { z } from 'zod';
import { errorCodeSchema } from './restore';

export const PROTOCOL_VERSION = 1 as const;

/** Close codes used on the host-agent WebSocket. */
export const CLOSE_CODES = {
  NORMAL: 1000,
  GOING_AWAY: 1001,
  /** Invalid or unknown message. */
  INVALID_MESSAGE: 4400,
  /** Bad or revoked host token. */
  UNAUTHORIZED: 4401,
  /** hello.hostId does not match the authenticated token. */
  FORBIDDEN: 4403,
  /** No hello within the handshake window. */
  HANDSHAKE_TIMEOUT: 4408,
  /** Another connection for the same host replaced this one. */
  REPLACED: 4409,
  /** Peer is not reading fast enough (send buffer overflow). */
  BACKPRESSURE: 4429,
  /** Host considered dead (no heartbeat). */
  STALE: 4410,
} as const;

const id = z.string().min(1).max(128);
const shortText = z.string().max(500);

export const vmStatusSchema = z.enum(['running', 'stopped']);
export type VmStatus = z.infer<typeof vmStatusSchema>;

export const inventoryItemSchema = z.object({
  externalRef: z.string().min(1).max(200),
  status: vmStatusSchema,
  ip: z.string().max(64).optional(),
});
export type InventoryItem = z.infer<typeof inventoryItemSchema>;

/** A prepared computer on the server that new computers are copied from. */
export const templateItemSchema = z.object({
  ref: z.string().min(1).max(500),
  name: z.string().min(1).max(100),
  os: z.string().min(1).max(80),
  apps: z.string().max(200),
});
export type TemplateItem = z.infer<typeof templateItemSchema>;
export const MAX_TEMPLATES = 200;

/** Hard cap on inventory length per message (a single host never runs more VMs than this). */
export const MAX_INVENTORY = 2000;

export const capacitySchema = z.object({
  cpuCores: z.number().int().min(0).max(4096),
  ramMb: z
    .number()
    .int()
    .min(0)
    .max(64 * 1024 * 1024),
  diskGb: z.number().int().min(0).max(10_000_000),
  diskUsedGb: z.number().int().min(0).max(10_000_000),
});
export type Capacity = z.infer<typeof capacitySchema>;

const base = { v: z.literal(PROTOCOL_VERSION) };

// ---------- host → gateway ----------
export const helloSchema = z.object({
  ...base,
  type: z.literal('hello'),
  hostId: id,
  agentVersion: z.string().min(1).max(50),
  /** Hypervisor OS description (e.g. "Proxmox VE 8.2.4"); optional for older agents. */
  os: z.string().max(200).optional(),
  /** Additive: capability flags (see AGENT_FEATURES); absent on older agents. */
  features: z.array(z.string().min(1).max(40)).max(50).optional(),
  capacity: capacitySchema,
  inventory: z.array(inventoryItemSchema).max(MAX_INVENTORY),
});

export const heartbeatSchema = z.object({
  ...base,
  type: z.literal('heartbeat'),
  cpuPct: z.number().min(0).max(100),
  diskUsedGb: z.number().int().min(0).max(10_000_000),
  inventory: z.array(inventoryItemSchema).max(MAX_INVENTORY).optional(),
  /** Everything new computers can be made from; sent after connecting and when it changes. */
  templates: z.array(templateItemSchema).max(MAX_TEMPLATES).optional(),
});

export const jobStatusSchema = z.enum(['running', 'succeeded', 'failed']);

export const jobUpdateSchema = z.object({
  ...base,
  type: z.literal('job_update'),
  jobId: id,
  status: jobStatusSchema,
  progress: z.number().int().min(0).max(100),
  step: z.string().max(64),
  error: shortText.optional(),
  /** Additive: stable failure reason (JOB_ERROR_CODES) next to the free-text error. */
  errorCode: errorCodeSchema.optional(),
  result: z.record(z.string(), z.unknown()).optional(),
});

export const actionResultSchema = z.object({
  ...base,
  type: z.literal('action_result'),
  reqId: id,
  ok: z.boolean(),
  data: z.unknown().optional(),
  error: shortText.optional(),
  /** Additive: stable failure reason (JOB_ERROR_CODES). */
  errorCode: errorCodeSchema.optional(),
});

export const hostMessageSchema = z.discriminatedUnion('type', [
  helloSchema,
  heartbeatSchema,
  jobUpdateSchema,
  actionResultSchema,
]);

// ---------- gateway → host ----------
export const welcomeSchema = z.object({
  ...base,
  type: z.literal('welcome'),
  heartbeatSec: z.number().int().min(1).max(3600),
});

export const jobTypeSchema = z.enum([
  'create_vm',
  'start',
  'stop',
  'restart',
  'resize',
  'delete',
  'backup',
  'restore',
  'agent_action',
  'restore_file',
  'restore_vm',
]);
export type JobType = z.infer<typeof jobTypeSchema>;

export const runJobSchema = z.object({
  ...base,
  type: z.literal('run_job'),
  job: z.object({
    id,
    type: jobTypeSchema,
    machineId: id.nullable(),
    payload: z.record(z.string(), z.unknown()),
  }),
});

export const actionSchema = z.object({
  ...base,
  type: z.literal('action'),
  reqId: id,
  machineRef: z.string().min(1).max(200),
  tool: z.string().min(1).max(64),
  args: z.record(z.string(), z.unknown()),
});

export const pingSchema = z.object({ ...base, type: z.literal('ping') });

export const gatewayMessageSchema = z.discriminatedUnion('type', [
  welcomeSchema,
  runJobSchema,
  actionSchema,
  pingSchema,
]);

export type Hello = z.infer<typeof helloSchema>;
export type Heartbeat = z.infer<typeof heartbeatSchema>;
export type JobUpdate = z.infer<typeof jobUpdateSchema>;
export type ActionResult = z.infer<typeof actionResultSchema>;
export type HostMessage = z.infer<typeof hostMessageSchema>;
export type Welcome = z.infer<typeof welcomeSchema>;
export type RunJob = z.infer<typeof runJobSchema>;
export type JobSpec = RunJob['job'];
export type Action = z.infer<typeof actionSchema>;
export type Ping = z.infer<typeof pingSchema>;
export type GatewayMessage = z.infer<typeof gatewayMessageSchema>;

/** Distributive Omit so `Omit<HostMessage, 'v'>` keeps the union. */
export type WithoutVersion<T> = T extends unknown ? Omit<T, 'v'> : never;
