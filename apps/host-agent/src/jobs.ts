/**
 * Executes one gateway job on the driver and reports progress through `emit`.
 * Every job ends with exactly one terminal update (succeeded | failed).
 */
import {
  backupPayloadSchema,
  createVmPayloadSchema,
  isToolName,
  JOB_STEPS,
  type JobSpec,
  type JobUpdate,
  PROVISION_STEPS,
  RESTORE_STEPS,
  resizePayloadSchema,
  restoreFilePayloadSchema,
  restoreVmPayloadSchema,
  toolSchemas,
  vmRefPayloadSchema,
} from '@pc/protocol';
import { type Driver, DriverError, errorCodeOf } from './drivers/types';

export type JobEmit = (u: Omit<JobUpdate, 'v' | 'type'>) => void;

export function errorMessage(e: unknown): string {
  if (e instanceof DriverError) return e.message.slice(0, 500);
  if (e && typeof e === 'object' && 'issues' in e) return 'invalid job payload';
  return `internal error: ${e instanceof Error ? e.message : String(e)}`.slice(0, 500);
}

export async function executeJob(driver: Driver, job: JobSpec, emit: JobEmit): Promise<void> {
  let last = { progress: 0, step: JOB_STEPS.started as string };
  const running = (step: string, progress: number) => {
    last = { step, progress };
    emit({ jobId: job.id, status: 'running', progress, step });
  };
  const ok = (result: Record<string, unknown> = {}, step: string = JOB_STEPS.done) =>
    emit({ jobId: job.id, status: 'succeeded', progress: 100, step, result });
  try {
    switch (job.type) {
      case 'create_vm': {
        const p = createVmPayloadSchema.parse(job.payload);
        const res = await driver.createVm(
          {
            machineId: job.machineId,
            name: p.name,
            os: p.os,
            vcpu: p.vcpu,
            ramMb: p.ramMb,
            diskGb: p.diskGb,
            templateRef: p.templateRef ?? null,
            kind: p.kind,
            userEmail: p.userEmail ?? null,
            userName: p.userName ?? null,
          },
          running,
        );
        const notify = PROVISION_STEPS[PROVISION_STEPS.length - 1];
        ok({ ...res }, notify?.key ?? 'notify');
        return;
      }
      case 'start': {
        const { externalRef } = vmRefPayloadSchema.parse(job.payload);
        running(JOB_STEPS.starting, 20);
        await driver.start(externalRef);
        ok({ status: 'running' });
        return;
      }
      case 'stop': {
        const { externalRef } = vmRefPayloadSchema.parse(job.payload);
        running(JOB_STEPS.stopping, 20);
        await driver.stop(externalRef);
        ok({ status: 'stopped' });
        return;
      }
      case 'restart': {
        const { externalRef } = vmRefPayloadSchema.parse(job.payload);
        running(JOB_STEPS.restarting, 20);
        await driver.restart(externalRef);
        ok({ status: 'running' });
        return;
      }
      case 'resize': {
        const p = resizePayloadSchema.parse(job.payload);
        running(JOB_STEPS.resizing, 20);
        await driver.resize(p.externalRef, { vcpu: p.vcpu, ramMb: p.ramMb, diskGb: p.diskGb });
        ok({ vcpu: p.vcpu, ramMb: p.ramMb, diskGb: p.diskGb });
        return;
      }
      case 'delete': {
        const { externalRef } = vmRefPayloadSchema.parse(job.payload);
        running(JOB_STEPS.deleting, 20);
        await driver.delete(externalRef);
        ok({ deleted: true });
        return;
      }
      case 'backup': {
        const p = backupPayloadSchema.parse(job.payload);
        running(JOB_STEPS.backing_up, 10);
        const res = await driver.backup(p.externalRef, { offsite: p.offsite });
        ok({ ...res, offsite: p.offsite });
        return;
      }
      case 'agent_action': {
        const { externalRef } = vmRefPayloadSchema.parse(job.payload);
        const tool = String(job.payload.tool ?? '');
        if (!isToolName(tool)) throw new DriverError('INVALID', `unknown tool ${tool}`);
        const args = toolSchemas[tool].parse(job.payload.args ?? {}) as Record<string, unknown>;
        running(JOB_STEPS.started, 50);
        const data = await driver.action(externalRef, tool, args);
        ok({ data: data as unknown });
        return;
      }
      case 'restore_file': {
        const p = restoreFilePayloadSchema.parse(job.payload);
        running(RESTORE_STEPS.preparing, 5);
        const res = await driver.restoreFile(
          p.externalRef,
          { location: p.location, path: p.path, folderName: p.folderName },
          running,
        );
        ok({ ...res });
        return;
      }
      case 'restore_vm': {
        const p = restoreVmPayloadSchema.parse(job.payload);
        running(RESTORE_STEPS.preparing, 5);
        const res = await driver.restoreVm(
          {
            mode: p.mode,
            location: p.location,
            sourceRef: p.sourceRef,
            machineId: p.machineId ?? job.machineId,
            name: p.name,
            vcpu: p.vcpu,
            ramMb: p.ramMb,
            diskGb: p.diskGb,
          },
          running,
        );
        ok({ ...res, mode: p.mode });
        return;
      }
      case 'restore':
        throw new DriverError('UNSUPPORTED', 'restore is run from the backup console on this server version');
      default:
        throw new DriverError('UNSUPPORTED', `unsupported job type ${String(job.type)}`);
    }
  } catch (e) {
    emit({
      jobId: job.id,
      status: 'failed',
      progress: last.progress,
      step: last.step,
      error: errorMessage(e),
      errorCode: errorCodeOf(e),
    });
  }
}
