import { describe, expect, it } from 'vitest';
import {
  actionTarget,
  createVmPayloadSchema,
  decodeGatewayMessage,
  decodeHostMessage,
  encodeGatewayMessage,
  encodeHostMessage,
  FrameTooLargeError,
  isToolName,
  MAX_GATEWAY_FRAME_BYTES,
  MAX_HOST_FRAME_BYTES,
  normalizeAgentPath,
  PROVISION_STEPS,
  TOOL_NAMES,
  toolSchemas,
} from '../src/index';

const hello = {
  type: 'hello' as const,
  hostId: 'hst_abc',
  agentVersion: '1.0.0',
  capacity: { cpuCores: 16, ramMb: 65536, diskGb: 2000, diskUsedGb: 120 },
  inventory: [{ externalRef: '101', status: 'running' as const, ip: '10.0.0.5' }],
};

describe('codec: host → gateway', () => {
  it('round-trips every host message type', () => {
    const msgs = [
      hello,
      { ...hello, os: 'Proxmox VE 8.2.4' },
      { type: 'heartbeat' as const, cpuPct: 12.5, diskUsedGb: 130 },
      {
        type: 'heartbeat' as const,
        cpuPct: 0,
        diskUsedGb: 0,
        inventory: [{ externalRef: 'a', status: 'stopped' as const }],
      },
      { type: 'job_update' as const, jobId: 'job_1', status: 'running' as const, progress: 35, step: 'create_disk' },
      {
        type: 'job_update' as const,
        jobId: 'job_1',
        status: 'succeeded' as const,
        progress: 100,
        step: 'notify',
        result: { externalRef: '101' },
      },
      {
        type: 'job_update' as const,
        jobId: 'job_1',
        status: 'failed' as const,
        progress: 40,
        step: 'create_disk',
        error: 'no space',
      },
      { type: 'action_result' as const, reqId: 'r1', ok: true, data: { files: [] } },
      { type: 'action_result' as const, reqId: 'r1', ok: false, error: 'denied' },
    ];
    for (const m of msgs) {
      const text = encodeHostMessage(m);
      expect(JSON.parse(text).v).toBe(1);
      const d = decodeHostMessage(text);
      expect(d.ok).toBe(true);
      if (d.ok) expect(d.msg).toEqual({ v: 1, ...m });
    }
  });

  it('accepts Buffer and Buffer[] frames', () => {
    const text = encodeHostMessage({ type: 'heartbeat', cpuPct: 1, diskUsedGb: 2 });
    expect(decodeHostMessage(Buffer.from(text)).ok).toBe(true);
    expect(decodeHostMessage([Buffer.from(text.slice(0, 5)), Buffer.from(text.slice(5))]).ok).toBe(true);
  });

  it('rejects invalid JSON, wrong version, unknown type and bad fields', () => {
    expect(decodeHostMessage('{nope')).toEqual({ ok: false, error: 'invalid JSON' });
    expect(decodeHostMessage('[1,2]').ok).toBe(false);
    expect(decodeHostMessage('null').ok).toBe(false);
    const wrongV = decodeHostMessage(JSON.stringify({ ...hello, v: 2 }));
    expect(wrongV.ok).toBe(false);
    if (!wrongV.ok) expect(wrongV.error).toMatch(/version/);
    expect(decodeHostMessage(JSON.stringify({ v: 1, type: 'explode' })).ok).toBe(false);
    expect(decodeHostMessage(JSON.stringify({ v: 1, type: 'heartbeat', cpuPct: 101, diskUsedGb: 1 })).ok).toBe(false);
    expect(decodeHostMessage(JSON.stringify({ v: 1, type: 'heartbeat', cpuPct: -1, diskUsedGb: 1 })).ok).toBe(false);
    expect(
      decodeHostMessage(
        JSON.stringify({ v: 1, type: 'job_update', jobId: 'j', status: 'queued', progress: 1, step: '' }),
      ).ok,
    ).toBe(false);
    expect(
      decodeHostMessage(JSON.stringify({ v: 1, ...hello, inventory: [{ externalRef: '1', status: 'exploded' }] })).ok,
    ).toBe(false);
    // gateway-only message types are not accepted from hosts
    expect(decodeHostMessage(JSON.stringify({ v: 1, type: 'welcome', heartbeatSec: 5 })).ok).toBe(false);
  });

  it('enforces the frame size limit on decode and encode', () => {
    const big = 'x'.repeat(MAX_HOST_FRAME_BYTES + 1);
    const d = decodeHostMessage(big);
    expect(d.ok).toBe(false);
    if (!d.ok) expect(d.error).toMatch(/too large/);
    expect(() =>
      encodeHostMessage({ type: 'action_result', reqId: 'r', ok: true, data: 'y'.repeat(MAX_HOST_FRAME_BYTES) }),
    ).toThrow(FrameTooLargeError);
  });
});

describe('codec: gateway → host', () => {
  it('round-trips gateway messages', () => {
    const msgs = [
      { type: 'welcome' as const, heartbeatSec: 5 },
      { type: 'ping' as const },
      {
        type: 'run_job' as const,
        job: { id: 'job_1', type: 'create_vm' as const, machineId: 'mch_1', payload: { name: 'Lan', vcpu: 2 } },
      },
      { type: 'action' as const, reqId: 'r1', machineRef: '101', tool: 'list_files', args: { path: '/data' } },
    ];
    for (const m of msgs) {
      const d = decodeGatewayMessage(encodeGatewayMessage(m));
      expect(d.ok).toBe(true);
      if (d.ok) expect(d.msg).toEqual({ v: 1, ...m });
    }
  });

  it('rejects unknown job types and oversize frames', () => {
    const bad = JSON.stringify({
      v: 1,
      type: 'run_job',
      job: { id: 'j', type: 'format_c', machineId: null, payload: {} },
    });
    expect(decodeGatewayMessage(bad).ok).toBe(false);
    expect(() =>
      encodeGatewayMessage({
        type: 'action',
        reqId: 'r',
        machineRef: '1',
        tool: 'write_file',
        args: { content: 'z'.repeat(MAX_GATEWAY_FRAME_BYTES) },
      }),
    ).toThrow(FrameTooLargeError);
  });
});

describe('tools', () => {
  it('exposes exactly the ten MCP tools from the spec', () => {
    expect(TOOL_NAMES.sort()).toEqual(
      [
        'click',
        'list_files',
        'move_to_trash',
        'open_url',
        'press_keys',
        'read_file',
        'run_command',
        'screenshot',
        'type_text',
        'write_file',
      ].sort(),
    );
    expect(isToolName('read_file')).toBe(true);
    expect(isToolName('rm_rf')).toBe(false);
    expect(isToolName('__proto__')).toBe(false);
  });

  it('validates tool arguments', () => {
    expect(toolSchemas.click.safeParse({ x: 10, y: 20 }).success).toBe(true);
    expect(toolSchemas.click.safeParse({ x: -1, y: 20 }).success).toBe(false);
    expect(toolSchemas.click.safeParse({ x: 1.5, y: 20 }).success).toBe(false);
    expect(toolSchemas.press_keys.safeParse({ keys: [] }).success).toBe(false);
    expect(toolSchemas.press_keys.safeParse({ keys: ['ctrl', 's'] }).success).toBe(true);
    expect(toolSchemas.read_file.safeParse({ path: '/a\0b' }).success).toBe(false);
    expect(toolSchemas.open_url.safeParse({ url: 'javascript:alert(1)' }).success).toBe(false);
    expect(toolSchemas.open_url.safeParse({ url: 'file:///etc/passwd' }).success).toBe(false);
    expect(toolSchemas.open_url.safeParse({ url: 'https://crm.minhan.vn/x' }).success).toBe(true);
    expect(toolSchemas.write_file.safeParse({ path: '/a', content: 'x'.repeat(1024 * 1024 + 1) }).success).toBe(false);
    expect(toolSchemas.run_command.safeParse({ command: 'ls', timeoutSec: 500 }).success).toBe(false);
  });

  it('extracts the authorisation target of a tool call', () => {
    expect(actionTarget('read_file', { path: '/a' })).toEqual({ path: '/a' });
    expect(actionTarget('open_url', { url: 'https://x.vn' })).toEqual({ url: 'https://x.vn' });
    expect(actionTarget('click', { x: 1, y: 2 })).toEqual({});
  });
});

describe('normalizeAgentPath', () => {
  it('normalises POSIX paths and resolves traversal', () => {
    expect(normalizeAgentPath('/home/agent/./docs//a.txt')).toEqual({ style: 'posix', path: '/home/agent/docs/a.txt' });
    expect(normalizeAgentPath('/data/reports/../../etc/passwd')).toEqual({ style: 'posix', path: '/etc/passwd' });
    expect(normalizeAgentPath('/data/')).toEqual({ style: 'posix', path: '/data' });
    expect(normalizeAgentPath('/../../..')).toEqual({ style: 'posix', path: '/' });
  });

  it('normalises Windows paths', () => {
    expect(normalizeAgentPath('c:\\Users\\agent\\..\\Admin')).toEqual({ style: 'win', path: 'C:\\Users\\Admin' });
    expect(normalizeAgentPath('D:/Share/Ke-toan/')).toEqual({ style: 'win', path: 'D:\\Share\\Ke-toan' });
    expect(normalizeAgentPath('C:')).toEqual({ style: 'win', path: 'C:\\' });
  });

  it('rejects relative, UNC, mixed and NUL paths', () => {
    expect(() => normalizeAgentPath('docs/a.txt')).toThrow(/absolute/);
    expect(() => normalizeAgentPath('\\\\server\\share')).toThrow(/UNC/);
    expect(() => normalizeAgentPath('//server/share')).toThrow(/UNC/);
    expect(() => normalizeAgentPath('/a\\..\\b')).toThrow(/mixed/);
    expect(() => normalizeAgentPath('/a\0')).toThrow(/NUL/);
  });
});

describe('job payloads and steps', () => {
  it('fills defaults for missing or invalid create_vm fields', () => {
    const p = createVmPayloadSchema.parse({ name: 'Máy của Lan', vcpu: 'x', extra: 1 });
    expect(p.name).toBe('Máy của Lan');
    expect(p.vcpu).toBe(2);
    expect(p.ramMb).toBe(4096);
    expect(p.diskGb).toBe(80);
    expect((p as Record<string, unknown>).extra).toBe(1);
  });

  it('declares the five provisioning steps in order with increasing progress', () => {
    expect(PROVISION_STEPS.map((s) => s.key)).toEqual([
      'reserve_resources',
      'create_disk',
      'boot_install_connector',
      'create_user',
      'notify',
    ]);
    const prog = PROVISION_STEPS.map((s) => s.progress);
    expect([...prog].sort((a, b) => a - b)).toEqual(prog);
    expect(prog.at(-1)).toBe(100);
  });
});
