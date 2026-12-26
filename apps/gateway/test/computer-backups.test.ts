/**
 * File backups of added computers with the real programs: restic on the "computer", this gateway, rclone in front of
 * the storage (a folder here), PostgreSQL. What a computer that was broken into could try is tried here.
 */
import { type ChildProcess, execFile, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { agents, audit, auth, computerBackups, deliverOutbox, hosts, machines, type RepositoryPass } from '@pc/core';
import { createMachine, createTestDb, type SeededOrg, seedOrg, type TestDb } from '@pc/core/testing';
import { backupFiles, restoreFiles } from '@pc/host-agent';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ComputerBackupStore } from '../src/computer-backups';
import { createCoreAdapter } from '../src/core-adapter';
import { Metrics } from '../src/metrics';
import type { Gateway } from '../src/server';
import { startGateway, tempDir, until } from './helpers';

const STORE_PORT = 41_000 + (process.pid % 2000);
let t: TestDb;
let org: SeededOrg;
let gw: Gateway;
let dir: string;
let home: string;
let store: ChildProcess;
let computer: string;
let other: string;
const saved = { ...process.env };

const q = async <T>(text: string, params: unknown[] = []) => (await t.db.$client.query(text, params)).rows as T[];
const remote = () => path.join(dir, 'storage');
/** The pass a computer's agent receives with a job of this type. */
const passFor = async (machineId: string, type = 'backup', payload = {}): Promise<RepositoryPass> => {
  const [job] = await computerBackups(t.db).addPass('hst_any', [{ type, machineId, payload }]);
  return (job as unknown as { payload: { repository: RepositoryPass } }).payload.repository;
};
// Never spawnSync here: the gateway it talks to runs in this very process.
const restic = (r: RepositoryPass, ...args: string[]) =>
  new Promise<{ failed: boolean; stdout: string }>((resolve) => {
    const env = { ...process.env, RESTIC_REPOSITORY: `rest:${r.url}`, RESTIC_PASSWORD: r.password };
    execFile('restic', args, { env, timeout: 4000 }, (e, stdout) => resolve({ failed: !!e, stdout }));
  });
const tidier = () =>
  new ComputerBackupStore(
    computerBackups(t.db),
    { remote: remote(), storeUrl: '' },
    { error: (e: unknown) => expect(e).toBeUndefined(), info() {}, warn() {} } as never,
    new Metrics(),
  );

beforeAll(async () => {
  t = await createTestDb();
  org = await seedOrg(t.db, { hosts: [] });
  dir = await tempDir('pc-computer-backups-');
  home = path.join(await fs.realpath(dir), 'home');
  await fs.mkdir(path.join(home, 'Documents'), { recursive: true });
  await fs.mkdir(path.join(home, '.cache'));
  await fs.writeFile(path.join(home, 'Documents/hợp đồng [1].txt'), 'một');
  await fs.writeFile(path.join(home, '.cache/big'), 'x'.repeat(5000));
  const add = (name: string) => createMachine(t.db, org.orgId, { name, kind: 'physical', os: 'Ubuntu 24.04.3 LTS' });
  computer = await add('VPS của Lan');
  other = await add('VPS của Minh');
  process.env.PC_BACKUP_REMOTE = remote();
  process.env.PC_BACKUP_QUOTA_GB = '0.001';
  store = spawn('rclone', ['serve', 'restic', '--append-only', '--addr', `127.0.0.1:${STORE_PORT}`, remote()], {
    stdio: 'ignore',
  });
  const started = await startGateway(
    createCoreAdapter(t.db, {
      auth,
      hosts,
      machines,
      agents,
      audit,
      deliverOutbox,
      computerBackups: computerBackups(t.db),
    }),
    { computerBackups: { remote: remote(), storeUrl: `http://127.0.0.1:${STORE_PORT}` } },
  );
  gw = started.gw;
  process.env.GATEWAY_URL = started.url;
  await until(() =>
    fetch(`http://127.0.0.1:${STORE_PORT}/`).then(
      () => true,
      () => false,
    ),
  );
});
afterAll(async () => {
  await gw?.close();
  store?.kill();
  process.env = saved;
  await t?.drop();
  await fs.rm(dir, { recursive: true, force: true });
});

describe('file backups of added computers', { timeout: 60_000 }, () => {
  let snapshot: string;

  it('backs up the person’s files, not caches, and puts one back next to the original', async () => {
    const r = await backupFiles(home, await passFor(computer));
    snapshot = r.location;
    expect(r.sizeBytes).toBe(5); // "một" only
    await fs.rm(path.join(home, 'Documents/hợp đồng [1].txt'));
    const back = await restoreFiles(home, await passFor(computer, 'restore_file'), {
      location: snapshot,
      path: path.join(home, 'Documents/hợp đồng [1].txt'),
      folderName: 'Đã khôi phục',
    });
    expect(back).toMatchObject({ restoredTo: path.join(home, 'Documents/Đã khôi phục'), items: 1, bytes: 5 });
    expect(await fs.readFile(`${back.restoredTo}/hợp đồng [1].txt`, 'utf8')).toBe('một');
    await expect(
      restoreFiles(home, await passFor(computer, 'restore_file'), {
        location: snapshot,
        path: path.join(home, 'Documents/không có.txt'),
        folderName: 'Trống',
      }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(await fs.readdir(path.join(home, 'Documents'))).toEqual(['Đã khôi phục']);
  });

  it('stores nothing readable', async () => {
    const files = spawnSync('grep', ['-rl', 'hợp đồng\\|một', remote()], { encoding: 'utf8' });
    expect(files.stdout).toBe('');
    expect((await q<{ password: string }>('select password from computer_backups'))[0]?.password).toMatch(/^v1:/);
  });

  it('a computer cannot delete or replace its copies, nor write while restoring', async () => {
    const write = await passFor(computer);
    expect((await restic(write, 'forget', snapshot)).failed).toBe(true);
    const [pack] = await fs.readdir(path.join(remote(), org.orgId, computer, 'snapshots'));
    const url = new URL(`snapshots/${pack}`, write.url);
    const authorization = `Basic ${Buffer.from(`pc:${decodeURIComponent(url.password)}`).toString('base64')}`;
    url.username = url.password = '';
    const send = (method: string, u: string | URL = url, body?: string) =>
      fetch(u, {
        method,
        body,
        headers: { authorization, ...(body ? { 'content-type': 'application/octet-stream' } : {}) },
      });
    expect((await send('DELETE')).status).toBe(403);
    expect((await send('POST', url, 'overwritten')).status).toBe(403);
    expect((await send('GET')).status).toBe(200);
    expect((await restic(write, 'snapshots', '--no-lock', '--json')).stdout).toContain(snapshot);
    await expect(backupFiles(home, await passFor(computer, 'restore_file'))).rejects.toMatchObject({ code: 'BACKEND' });
  });

  it('a pass opens one computer’s copies only', async () => {
    const mine = new URL((await passFor(other)).url);
    const authorization = `Basic ${Buffer.from(`pc:${decodeURIComponent(mine.password)}`).toString('base64')}`;
    const status = async (p: string, headers = {}) => (await fetch(new URL(p, mine.origin), { headers })).status;
    expect(await status(`/v1/computer-backups/${computer}/config`, { authorization })).toBe(401);
    expect(await status(`/v1/computer-backups/${other}/config`)).toBe(401);
    for (const p of [`..%2f${computer}%2fconfig`, `data/..%2f..%2f${computer}%2fconfig`, 'data/xyz'])
      expect(await status(`/v1/computer-backups/${other}/${p}`, { authorization }), p).toBeGreaterThanOrEqual(401);
  });

  it('gives the files of one computer to another one', async () => {
    const home2 = path.join(path.dirname(home), 'home2');
    await fs.mkdir(home2);
    const back = await restoreFiles(home2, await passFor(other, 'restore_file', { sourceMachineId: computer }), {
      location: snapshot,
      path: path.join(home, 'Documents'),
      folderName: 'Từ máy cũ',
    });
    expect(back.restoredTo).toBe(path.join(home2, 'Từ máy cũ'));
    expect(await fs.readFile(path.join(back.restoredTo, 'Documents/hợp đồng [1].txt'), 'utf8')).toBe('một');
  });

  it('stops at the storage allowance with a clear error', async () => {
    await fs.writeFile(
      path.join(home, 'large'),
      Buffer.from(Array.from({ length: 2_000_000 }, (_, i) => (i * 7919) % 251)),
    );
    await fs.appendFile(path.join(home, 'large'), (await import('node:crypto')).randomBytes(2_000_000));
    await expect(backupFiles(home, await passFor(computer))).rejects.toMatchObject({ errorCode: 'DISK_FULL' });
    await fs.rm(path.join(home, 'large'));
  });

  it('drops old copies, corrects the size, and lists folders without the computer', async () => {
    // Of one day only the newest stays, and the very first copy while there are few.
    const between = (await backupFiles(home, await passFor(computer))).location;
    const newest = (await backupFiles(home, await passFor(computer))).location;
    for (const [id, location] of [
      ['bak_old', between],
      ['bak_new', newest],
    ])
      await q(
        "insert into backups (id, org_id, machine_id, status, location, started_at, finished_at) values ($1, $2, $3, 'ok', $4, now() - interval '3 days', now() - interval '3 days')",
        [id, org.orgId, computer, location],
      );
    await q(
      "update computer_backups set tidied_at = now() - interval '8 days', used_bytes = 999999 where machine_id = $1",
      [computer],
    );
    await tidier().tidy();
    expect(await q('select id from backups where machine_id = $1', [computer])).toEqual([{ id: 'bak_new' }]);
    const [r] = await q<{ used_bytes: string }>('select used_bytes from computer_backups where machine_id = $1', [
      computer,
    ]);
    expect(Number(r?.used_bytes)).toBeLessThan(50_000);
    expect(await tidier().list(org.orgId, computer, newest, home)).toMatchObject([{ name: 'Documents', type: 'dir' }]);
    expect(await tidier().list('org_other', computer, newest, home)).toBeNull();
  });

  it('starts one backup a day per computer that is on, and retries a failed one', async () => {
    await q('delete from backups');
    expect(await computerBackups(t.db).start()).toEqual({ jobs: 2 });
    expect(await computerBackups(t.db).start()).toEqual({ jobs: 0 });
    await q("update backups set status = 'failed', started_at = now() - interval '3 hours' where machine_id = $1", [
      other,
    ]);
    expect(await computerBackups(t.db).start()).toEqual({ jobs: 1 });
    await q("update backups set status = 'ok', started_at = now() - interval '21 hours'");
    await q("update hosts set status = 'offline'");
    expect(await computerBackups(t.db).start()).toEqual({ jobs: 0 });
  });

  it('deletes the copies 30 days after the computer was removed', async () => {
    await q('delete from machines where id = $1', [computer]);
    await tidier().tidy();
    expect(await fs.readdir(path.join(remote(), org.orgId))).toContain(computer);
    await q(
      "update computer_backups set removed_at = now() - interval '31 days', tidied_at = now() - interval '2 days' where machine_id = $1",
      [computer],
    );
    await tidier().tidy();
    expect(await fs.readdir(path.join(remote(), org.orgId))).not.toContain(computer);
    expect(await q('select 1 from computer_backups where machine_id = $1', [computer])).toEqual([]);
  });
});
