/**
 * Job payload shapes read by the host agent. Core writes `jobs.payload`; unknown keys are
 * ignored and missing keys fall back to defaults so that core and agent can evolve independently.
 */
import { z } from 'zod';
import { repositorySchema } from './repository';

const int = (min: number, max: number, def: number) => z.coerce.number().int().min(min).max(max).catch(def);

export const createVmPayloadSchema = z.looseObject({
  name: z.string().max(200).catch('machine'),
  os: z.string().max(200).catch(''),
  vcpu: int(1, 256, 2),
  ramMb: int(256, 4 * 1024 * 1024, 4096),
  diskGb: int(1, 64 * 1024, 80),
  /** The template on that server, as it reported it (Proxmox: VM number, Hyper-V: path of the disk). */
  templateRef: z.string().max(1000).nullish().catch(null),
  /** The company's, for the clock of an Ubuntu computer. */
  timeZone: z.string().max(64).nullish().catch(null),
  /** Account to set up in the new computer. The gateway adds it when it sends the job; it is never stored with it. */
  account: z.object({ username: z.string().min(1).max(20), password: z.string().min(12).max(120) }).optional(),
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
  repository: repositorySchema.optional(),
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
