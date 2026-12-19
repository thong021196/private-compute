/**
 * Job payload shapes read by the host agent. Core writes `jobs.payload`; unknown keys are
 * ignored and missing keys fall back to defaults so that core and agent can evolve independently.
 */
import { z } from 'zod';

const int = (min: number, max: number, def: number) => z.coerce.number().int().min(min).max(max).catch(def);

export const createVmPayloadSchema = z.looseObject({
  name: z.string().max(200).catch('machine'),
  os: z.string().max(200).catch(''),
  vcpu: int(1, 256, 2),
  ramMb: int(256, 4 * 1024 * 1024, 4096),
  diskGb: int(1, 64 * 1024, 80),
  templateId: z.string().max(200).nullish().catch(null),
  /** Driver-specific template reference (Proxmox template vmid / Hyper-V parent VHDX path). */
  templateRef: z.string().max(1000).nullish().catch(null),
  kind: z.string().max(32).catch('employee'),
  userEmail: z.string().max(320).nullish().catch(null),
  userName: z.string().max(200).nullish().catch(null),
  agentId: z.string().max(200).nullish().catch(null),
});
export type CreateVmPayload = z.infer<typeof createVmPayloadSchema>;

export const vmRefPayloadSchema = z.looseObject({
  externalRef: z.string().min(1).max(200),
});

export const resizePayloadSchema = z.looseObject({
  externalRef: z.string().min(1).max(200),
  vcpu: int(1, 256, 2),
  ramMb: int(256, 4 * 1024 * 1024, 4096),
  diskGb: int(1, 64 * 1024, 80),
});

export const backupPayloadSchema = z.looseObject({
  externalRef: z.string().min(1).max(200),
  offsite: z.boolean().catch(false),
});

export interface CreateVmResult {
  externalRef: string;
  ip?: string;
  [k: string]: unknown;
}

export interface BackupResult {
  sizeBytes: number;
  location: string;
  [k: string]: unknown;
}
