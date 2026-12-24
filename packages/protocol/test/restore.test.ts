import { describe, expect, it } from 'vitest';
import {
  AGENT_FEATURES,
  backupListArgsSchema,
  decodeGatewayMessage,
  decodeHostMessage,
  encodeGatewayMessage,
  encodeHostMessage,
  isJobErrorCode,
  isSystemTool,
  isToolName,
  JOB_ERROR_CODES,
  normalizeJobErrorCode,
  RESTORE_JOB_TYPES,
  restoreFilePayloadSchema,
  restoreVmPayloadSchema,
} from '../src';

describe('restore protocol (additive)', () => {
  it('accepts restore job types in run_job and keeps rejecting unknown ones', () => {
    for (const type of RESTORE_JOB_TYPES) {
      const text = encodeGatewayMessage({
        type: 'run_job',
        job: { id: 'job_1', type, machineId: 'mch_1', payload: { externalRef: '101' } },
      });
      const d = decodeGatewayMessage(text);
      expect(d.ok).toBe(true);
    }
    const bad = JSON.stringify({
      v: 1,
      type: 'run_job',
      job: { id: 'j', type: 'restore_all', machineId: null, payload: {} },
    });
    expect(decodeGatewayMessage(bad).ok).toBe(false);
  });

  it('carries errorCode on job_update and action_result; frames without it still decode (backward compatible)', () => {
    const withCode = encodeHostMessage({
      type: 'job_update',
      jobId: 'job_1',
      status: 'failed',
      progress: 10,
      step: 'reserve_resources',
      error: 'not enough RAM or disk on this server',
      errorCode: 'CAPACITY',
    });
    const d = decodeHostMessage(withCode);
    expect(d.ok && d.msg.type === 'job_update' && d.msg.errorCode).toBe('CAPACITY');
    const old = JSON.stringify({
      v: 1,
      type: 'job_update',
      jobId: 'j',
      status: 'failed',
      progress: 0,
      step: 'x',
      error: 'e',
    });
    expect(decodeHostMessage(old).ok).toBe(true);
    const ar = JSON.stringify({
      v: 1,
      type: 'action_result',
      reqId: 'r',
      ok: false,
      error: 'gone',
      errorCode: 'NOT_FOUND',
    });
    expect(decodeHostMessage(ar).ok).toBe(true);
    // A future code from a newer agent is accepted on the wire and normalised by the receiver.
    const future = JSON.stringify({ v: 1, type: 'action_result', reqId: 'r', ok: false, errorCode: 'QUOTA_EXCEEDED' });
    expect(decodeHostMessage(future).ok).toBe(true);
    const lower = JSON.stringify({ v: 1, type: 'action_result', reqId: 'r', ok: false, errorCode: 'drop table' });
    expect(decodeHostMessage(lower).ok).toBe(false);
  });

  it('hello may announce features; older hellos without features still decode', () => {
    const hello = {
      type: 'hello' as const,
      hostId: 'hst_1',
      agentVersion: '1.1.0',
      features: Object.values(AGENT_FEATURES),
      capacity: { cpuCores: 8, ramMb: 32768, diskGb: 500, diskUsedGb: 20 },
      inventory: [],
    };
    const d = decodeHostMessage(encodeHostMessage(hello));
    expect(d.ok && d.msg.type === 'hello' && d.msg.features).toEqual([
      'restore',
      'backup_browse',
      'error_codes',
      'desktop_relay',
    ]);
    const { features: _f, ...old } = hello;
    expect(decodeHostMessage(JSON.stringify({ v: 1, ...old })).ok).toBe(true);
  });

  it('normalises error codes', () => {
    expect(JOB_ERROR_CODES).toContain('HOST_OFFLINE');
    expect(isJobErrorCode('DISK_FULL')).toBe(true);
    expect(isJobErrorCode('disk_full')).toBe(false);
    expect(normalizeJobErrorCode(undefined)).toBeNull();
    expect(normalizeJobErrorCode('TIMEOUT')).toBe('TIMEOUT');
    expect(normalizeJobErrorCode('SOMETHING_NEW')).toBe('INTERNAL');
  });

  it('keeps system tools out of the MCP tool list', () => {
    expect(isSystemTool('backup_list')).toBe(true);
    expect(isToolName('backup_list')).toBe(false);
    expect(isSystemTool('list_files')).toBe(false);
    expect(backupListArgsSchema.parse({ location: 'local:backup/x.vma.zst' })).toEqual({
      location: 'local:backup/x.vma.zst',
      path: '/',
    });
    expect(backupListArgsSchema.safeParse({ location: 'x', path: 'a\0b' }).success).toBe(false);
  });

  it('validates restore payloads (folder names cannot contain path separators)', () => {
    const ok = restoreFilePayloadSchema.parse({
      externalRef: '101',
      location: 'mock://mock-1/2026',
      path: 'C:\\Users\\lan\\Documents\\Báo cáo.xlsx',
      folderName: 'Đã khôi phục 18-12-2026 23-04',
    });
    expect(ok.folderName).toContain('khôi phục');
    expect(restoreFilePayloadSchema.safeParse({ ...ok, folderName: '..\\..\\Windows' }).success).toBe(false);
    const vm = restoreVmPayloadSchema.parse({ mode: 'copy', location: 'l', sourceRef: '101', vcpu: 'x' });
    expect(vm).toMatchObject({ mode: 'copy', vcpu: 2, ramMb: 4096, diskGb: 80 });
    expect(vm.machineId ?? null).toBeNull();
    expect(restoreVmPayloadSchema.safeParse({ mode: 'merge', location: 'l', sourceRef: '1' }).success).toBe(false);
  });
});
