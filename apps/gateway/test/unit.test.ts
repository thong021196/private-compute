import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { describe, expect, it, vi } from 'vitest';
import { loadConfig, parseDesktopKey } from '../src/config';
import type { Beat } from '../src/core-adapter';
import { MAIL_LOCK, MAINTENANCE_LOCK, type MailTransport } from '../src/core-adapter';
import { asciiJson, decryptDesktopToken, encryptDesktopToken, validateDesktopToken } from '../src/desktop';
import { HeartbeatCoalescer } from '../src/heartbeats';
import { nullLog, redactUrl } from '../src/log';
import { Maintenance, OutboxDelivery } from '../src/maintenance';
import { toToolResult } from '../src/mcp';
import { Metrics } from '../src/metrics';
import { OfflineSweeper } from '../src/sweeper';
import { FakeCore } from './fake-core';

const beat = (hostId: string, at = new Date(), extra: Partial<Beat> = {}): Beat => ({
  hostId,
  cpuPct: 10,
  diskUsedGb: 100,
  at,
  ...extra,
});

describe('HeartbeatCoalescer', () => {
  it('keeps the latest beat per host and writes all of them in ONE call per flush', async () => {
    const calls: Beat[][] = [];
    const c = new HeartbeatCoalescer(async (b) => void calls.push(b), {
      intervalMs: 1000,
      log: nullLog,
      metrics: new Metrics(),
    });
    for (let i = 0; i < 500; i++) c.add(beat(`hst_${i % 100}`, new Date(), { cpuPct: Math.floor(i / 100) }));
    expect(c.size).toBe(100);
    await c.flush();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toHaveLength(100);
    expect(calls[0]?.find((b) => b.hostId === 'hst_7')?.cpuPct).toBe(4); // latest of 5 beats
    expect(c.stats).toMatchObject({ flushes: 1, beatsWritten: 100, lastBatchSize: 100 });
    await c.flush(); // nothing pending → no call
    expect(calls).toHaveLength(1);
  });

  it('keeps inventory from an earlier beat in the same window', async () => {
    const calls: Beat[][] = [];
    const c = new HeartbeatCoalescer(async (b) => void calls.push(b), {
      intervalMs: 1000,
      log: nullLog,
      metrics: new Metrics(),
    });
    c.add(beat('h', new Date(), { vms: [{ externalRef: '101', status: 'running' }] }));
    c.add(beat('h', new Date(), { cpuPct: 55 }));
    await c.flush();
    expect(calls[0]?.[0]).toMatchObject({ cpuPct: 55, vms: [{ externalRef: '101', status: 'running' }] });
  });

  it('re-queues a failed batch without overwriting newer beats', async () => {
    let fail = true;
    const calls: Beat[][] = [];
    const metrics = new Metrics();
    const c = new HeartbeatCoalescer(
      async (b) => {
        if (fail) throw new Error('db down');
        calls.push(b);
      },
      { intervalMs: 1000, log: nullLog, metrics },
    );
    c.add(beat('a', new Date(1000), { cpuPct: 1 }));
    c.add(beat('b', new Date(1000), { cpuPct: 1 }));
    await c.flush();
    expect(c.stats.failures).toBe(1);
    c.add(beat('a', new Date(2000), { cpuPct: 2 })); // newer beat for a
    fail = false;
    await c.flush();
    expect(calls[0]?.map((b) => [b.hostId, b.cpuPct]).sort()).toEqual([
      ['a', 2],
      ['b', 1],
    ]);
    expect(metrics.value('pc_gateway_heartbeat_flush_failures_total')).toBe(1);
  });

  it('flushes on its timer and on stop, never overlapping writes', async () => {
    vi.useFakeTimers();
    try {
      let concurrent = 0;
      let maxConcurrent = 0;
      let release!: () => void;
      const calls: number[] = [];
      const c = new HeartbeatCoalescer(
        async (b) => {
          concurrent++;
          maxConcurrent = Math.max(maxConcurrent, concurrent);
          calls.push(b.length);
          if (calls.length === 1) await new Promise<void>((r) => (release = r));
          concurrent--;
        },
        { intervalMs: 2000, log: nullLog, metrics: new Metrics() },
      );
      c.start();
      c.add(beat('a'));
      await vi.advanceTimersByTimeAsync(2000);
      c.add(beat('b'));
      await vi.advanceTimersByTimeAsync(2000); // first write still running → shares it
      expect(calls).toEqual([1]);
      release();
      await vi.advanceTimersByTimeAsync(2000);
      expect(calls).toEqual([1, 1]);
      c.add(beat('c'));
      await c.stop();
      expect(calls).toEqual([1, 1, 1]);
      expect(maxConcurrent).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('OfflineSweeper', () => {
  it('marks silent hosts offline and audits host.offline once per host', async () => {
    const core = new FakeCore();
    core.addHost('t1', 'hst_a');
    core.addHost('t2', 'hst_b');
    await core.recordHeartbeats([beat('hst_a', new Date(Date.now() - 130_000)), beat('hst_b', new Date())]);
    const metrics = new Metrics();
    const s = new OfflineSweeper(core, { intervalMs: 30_000, offlineAfterMs: 120_000, log: nullLog, metrics });
    expect((await s.sweep()).map((h) => h.hostId)).toEqual(['hst_a']);
    expect(core.hosts.get('hst_a')?.status).toBe('offline');
    expect(core.hosts.get('hst_b')?.status).toBe('online');
    expect(core.audits).toEqual([{ action: 'host.offline', result: 'warn', hostId: 'hst_a' }]);
    expect(await s.sweep()).toEqual([]); // idempotent
    expect(metrics.value('pc_gateway_hosts_marked_offline_total')).toBe(1);
  });

  it('survives core errors', async () => {
    const core = new FakeCore();
    core.markStaleHostsOffline = async () => {
      throw new Error('db down');
    };
    const s = new OfflineSweeper(core, {
      intervalMs: 30_000,
      offlineAfterMs: 120_000,
      log: nullLog,
      metrics: new Metrics(),
    });
    expect(await s.sweep()).toEqual([]);
  });
});

describe('Maintenance', () => {
  it('purges scheduled machine deletions and expired auth rows, one pass at a time', async () => {
    const core = new FakeCore();
    const metrics = new Metrics();
    const m = new Maintenance(core, { intervalMs: 600_000, log: nullLog, metrics });
    const [a, b] = await Promise.all([m.run(), m.run()]); // concurrent calls share the pass
    expect(a).toBe(b);
    expect(a).toEqual({ ran: true, purgedMachines: 1, errors: 0 });
    expect(core.purgeCalls).toBe(1);
    expect(core.expiredCalls).toBe(1);
    expect(metrics.value('pc_gateway_machines_purged_total')).toBe(1);
    expect(metrics.value('pc_gateway_maintenance_runs_total', { result: 'ok' })).toBe(1);
  });

  it('skips when another replica holds the lock and isolates failures', async () => {
    const core = new FakeCore();
    const m = new Maintenance(core, { intervalMs: 600_000, log: nullLog, metrics: new Metrics() });
    core.heldLocks.add(MAINTENANCE_LOCK);
    expect(await m.run()).toEqual({ ran: false, purgedMachines: 0, errors: 0 });
    expect(core.purgeCalls + core.expiredCalls).toBe(0);
    core.heldLocks.delete(MAINTENANCE_LOCK);
    core.purgeScheduledDeletions = async () => {
      throw new Error('db down');
    };
    expect(await m.run()).toEqual({ ran: true, purgedMachines: 0, errors: 1 });
    expect(core.expiredCalls).toBe(1); // purgeExpired still ran
  });

  it('runs after the initial delay and then on every interval', async () => {
    vi.useFakeTimers();
    try {
      const core = new FakeCore();
      const m = new Maintenance(core, {
        intervalMs: 600_000,
        initialDelayMs: 30_000,
        log: nullLog,
        metrics: new Metrics(),
      });
      m.start();
      await vi.advanceTimersByTimeAsync(29_000);
      expect(core.expiredCalls).toBe(0);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(core.expiredCalls).toBe(1);
      await vi.advanceTimersByTimeAsync(600_000);
      expect(core.expiredCalls).toBe(2);
      expect(core.purgeCalls).toBe(2);
      await m.stop();
      await vi.advanceTimersByTimeAsync(600_000);
      expect(core.expiredCalls).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('OutboxDelivery', () => {
  const transport = () => {
    const sent: unknown[] = [];
    const t: MailTransport = {
      sendMail: async (m) => {
        sent.push(m);
        return { messageId: m.messageId };
      },
    };
    return { t, sent };
  };

  it('is off without SMTP_URL: one startup log line, no delivery', async () => {
    const core = new FakeCore();
    const lines: string[] = [];
    const log = { ...nullLog, info: (_o: object, msg?: string) => void lines.push(msg ?? '') };
    const d = new OutboxDelivery(core, { transport: null, intervalMs: 15_000, log, metrics: new Metrics() });
    d.start();
    d.start();
    expect(d.enabled).toBe(false);
    expect(lines.filter((l) => l.includes('SMTP_URL is not set'))).toHaveLength(1);
    expect(await d.run()).toEqual({ ran: false, report: null, error: false });
    expect(core.mailCalls).toBe(0);
  });

  it('delivers through the transport under the mail lock and counts results', async () => {
    const core = new FakeCore();
    core.mailReport = { claimed: 3, sent: 2, retried: 1, failed: 0 };
    const { t, sent } = transport();
    const metrics = new Metrics();
    const d = new OutboxDelivery(core, { transport: t, intervalMs: 15_000, log: nullLog, metrics });
    const [a, b] = await Promise.all([d.run(), d.run()]);
    expect(a).toBe(b);
    expect(a).toEqual({ ran: true, report: { claimed: 3, sent: 2, retried: 1, failed: 0 }, error: false });
    expect(core.mailCalls).toBe(1);
    expect(sent).toHaveLength(1);
    expect(metrics.value('pc_gateway_mail_sent_total')).toBe(2);
    expect(metrics.value('pc_gateway_mail_retried_total')).toBe(1);
    core.heldLocks.add(MAIL_LOCK); // another replica is sending
    expect((await d.run()).ran).toBe(false);
    expect(core.mailCalls).toBe(1);
    core.heldLocks.delete(MAIL_LOCK);
    core.deliverOutbox = async () => {
      throw new Error('smtp down');
    };
    expect(await d.run()).toEqual({ ran: true, report: null, error: true });
    expect(metrics.value('pc_gateway_mail_errors_total')).toBe(1);
  });

  it('runs every interval once started', async () => {
    vi.useFakeTimers();
    try {
      const core = new FakeCore();
      const d = new OutboxDelivery(core, {
        transport: transport().t,
        intervalMs: 15_000,
        log: nullLog,
        metrics: new Metrics(),
      });
      d.start();
      await vi.advanceTimersByTimeAsync(45_000);
      expect(core.mailCalls).toBe(3);
      await d.stop();
      await vi.advanceTimersByTimeAsync(45_000);
      expect(core.mailCalls).toBe(3);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('Metrics', () => {
  it('renders Prometheus text with labels and collected gauges', () => {
    const m = new Metrics();
    m.inc('a_total', 'A', { type: 'heartbeat' });
    m.inc('a_total', 'A', { type: 'heartbeat' }, 2);
    m.inc('a_total', 'A', { type: 'he"llo' });
    m.set('g', 'G', 1.5);
    m.gauge('rss', 'RSS', () => 42);
    const text = m.render();
    expect(text).toContain('# TYPE a_total counter');
    expect(text).toContain('a_total{type="heartbeat"} 3');
    expect(text).toContain('a_total{type="he\\"llo"} 1');
    expect(text).toContain('g 1.5');
    expect(text).toContain('rss 42');
    expect(m.value('a_total', { type: 'heartbeat' })).toBe(3);
  });

  it('computes messages per second over a 10 s window', () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-12-19T10:00:00.000Z'));
      const m = new Metrics();
      for (let s = 0; s < 10; s++) {
        for (let i = 0; i < 50; i++) m.messageReceived('heartbeat');
        vi.advanceTimersByTime(1000);
      }
      expect(m.messagesPerSecond()).toBe(50);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('config & logging helpers', () => {
  it('parses env with defaults and validates the desktop key', () => {
    const c = loadConfig({ GATEWAY_PORT: '4100', DESKTOP_TOKEN_KEY: 'ab'.repeat(32), GUACD_HOST: 'guacd' });
    expect(c).toMatchObject({
      port: 4100,
      heartbeatSec: 5,
      flushIntervalMs: 2000,
      sweepIntervalMs: 30_000,
      offlineAfterMs: 120_000,
      guacd: { host: 'guacd', port: 4822 },
    });
    expect(c.desktopTokenKey?.length).toBe(32);
    expect(() => parseDesktopKey('abc')).toThrow(/64 hex/);
    expect(parseDesktopKey(undefined)).toBeNull();
    expect(() => loadConfig({ GATEWAY_PORT: 'x' })).toThrow();
  });

  it('redacts credentials in URLs', () => {
    expect(redactUrl('/v1/desktop?token=abc&width=1024')).toBe('/v1/desktop?token=%5Bredacted%5D&width=1024');
    expect(redactUrl('/health')).toBe('/health');
  });
});

describe('desktop tokens', () => {
  const key = randomBytes(32);
  const payload = (over: Record<string, unknown> = {}) => ({
    connection: { type: 'rdp', settings: { hostname: '10.0.0.5', port: '3389', 'disable-copy': true } },
    machineId: 'mch_1',
    userId: 'usr_1',
    mode: 'use',
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    watermark: 'Trần Lan · lan@minhan.vn',
    ...over,
  });

  it('round-trips and is readable by guacamole-lite (ASCII-escaped JSON)', () => {
    const token = encryptDesktopToken(payload(), key);
    expect(decryptDesktopToken(token, key)).toMatchObject({
      machineId: 'mch_1',
      watermark: 'Trần Lan · lan@minhan.vn',
    });
    const require = createRequire(import.meta.url);
    const Crypt = require('guacamole-lite/lib/Crypt.js') as new (
      c: string,
      k: Buffer,
    ) => { decrypt(t: string): unknown };
    expect(new Crypt('AES-256-CBC', key).decrypt(token)).toMatchObject({
      watermark: 'Trần Lan · lan@minhan.vn',
      connection: { type: 'rdp' },
    });
    expect(asciiJson({ a: 'é' })).toBe('{"a":"\\u00e9"}');
  });

  it('accepts valid tokens and rejects expired, malformed, wrong-key and over-long ones', () => {
    expect(validateDesktopToken(encryptDesktopToken(payload(), key), key)).toMatchObject({ ok: true });
    expect(validateDesktopToken(encryptDesktopToken(payload({ expiresAt: Date.now() + 30_000 }), key), key).ok).toBe(
      true,
    );
    expect(
      validateDesktopToken(
        encryptDesktopToken(payload({ expiresAt: undefined, exp: Math.floor(Date.now() / 1000) + 30 }), key),
        key,
      ).ok,
    ).toBe(true);
    expect(
      validateDesktopToken(
        encryptDesktopToken(payload({ expiresAt: new Date(Date.now() - 1000).toISOString() }), key),
        key,
      ),
    ).toEqual({ ok: false, reason: 'token expired' });
    expect(validateDesktopToken(encryptDesktopToken(payload({ expiresAt: undefined }), key), key)).toEqual({
      ok: false,
      reason: 'token has no expiry',
    });
    expect(validateDesktopToken(encryptDesktopToken(payload({ expiresAt: Date.now() + 3_600_000 }), key), key)).toEqual(
      { ok: false, reason: 'token lifetime too long' },
    );
    expect(
      validateDesktopToken(encryptDesktopToken(payload({ connection: { type: 'telnet', settings: {} } }), key), key).ok,
    ).toBe(false);
    expect(validateDesktopToken(encryptDesktopToken(payload(), randomBytes(32)), key)).toEqual({
      ok: false,
      reason: 'invalid token',
    });
    expect(validateDesktopToken('not-base64-json', key)).toEqual({ ok: false, reason: 'invalid token' });
    expect(validateDesktopToken(null, key)).toEqual({ ok: false, reason: 'missing token' });
    expect(validateDesktopToken('x'.repeat(20_000), key)).toEqual({ ok: false, reason: 'token too large' });
  });
});

describe('toToolResult', () => {
  it('maps screenshots to image content and files to text', () => {
    expect(toToolResult('screenshot', { mimeType: 'image/png', data: 'AAAA' })).toEqual({
      content: [{ type: 'image', data: 'AAAA', mimeType: 'image/png' }],
    });
    expect(toToolResult('read_file', { content: 'hello', size: 5 })).toEqual({
      content: [{ type: 'text', text: 'hello' }],
    });
    expect(toToolResult('list_files', { entries: [] }).content[0]).toMatchObject({ type: 'text' });
  });
});
