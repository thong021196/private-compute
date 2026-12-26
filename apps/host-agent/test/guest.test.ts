/** `pc-host guest`: what runs inside an Ubuntu computer, with the desktop service it passes AI actions on to. */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import type net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { answerGuest, type GuestRequest } from '../src/desktop/guest';
import { LinuxDesktop } from '../src/desktop/linux';
import { serveDesktop } from '../src/desktop/socket';

let dir: string;
let server: net.Server;
const ask = async (request: GuestRequest) =>
  JSON.parse(
    Buffer.from(
      await answerGuest(Buffer.from(JSON.stringify(request)).toString('base64'), `${dir}/s.sock`),
      'base64',
    ).toString('utf8'),
  );

beforeAll(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pc-guest-'));
  await fs.mkdir(path.join(dir, 'home/Hợp đồng'), { recursive: true });
  server = serveDesktop({ path: `${dir}/s.sock` }, new LinuxDesktop(path.join(dir, 'home')));
});
afterAll(async () => {
  server.close();
  await fs.rm(dir, { recursive: true, force: true });
});

describe('pc-host guest', () => {
  it('passes an AI action on and brings the answer or the reason back', async () => {
    const write = { path: '~/báo cáo.txt', content: 'đủ' };
    expect(await ask({ do: 'action', tool: 'write_file', args: write })).toMatchObject({ ok: true });
    expect(await fs.readFile(path.join(dir, 'home/báo cáo.txt'), 'utf8')).toBe('đủ');
    expect(await ask({ do: 'action', tool: 'read_file', args: { path: '~/không có' } })).toMatchObject({
      ok: false,
      code: 'NOT_FOUND',
    });
  });

  const pack = async (name: string, text: string) => {
    const src = await fs.mkdtemp(path.join(dir, 'src-'));
    await fs.writeFile(path.join(src, name), text);
    const file = path.join(dir, `${name}.b64`);
    await fs.writeFile(file, execFileSync('tar', ['-cf', '-', '-C', src, name]).toString('base64'));
    return file;
  };

  it('unpacks next to the original, never over it, and leaves nothing behind', async () => {
    const parent = path.join(dir, 'home/Hợp đồng');
    for (const folder of ['Đã khôi phục', 'Đã khôi phục (2)']) {
      const file = await pack('a.txt', 'cũ');
      const r = await ask({ do: 'unpack', file, path: `${parent}/a.txt`, folderName: 'Đã khôi phục' });
      expect(r.data).toMatchObject({ restoredTo: `${parent}/${folder}/a.txt`, items: 1 });
      expect(await fs.readFile(r.data.restoredTo, 'utf8')).toBe('cũ');
      await expect(fs.stat(file)).rejects.toThrow();
    }
  });

  it('refuses a folder name that points elsewhere', async () => {
    const file = await pack('b.txt', 'x');
    const r = await ask({ do: 'unpack', file, path: `${dir}/home/b.txt`, folderName: '../../etc' });
    expect(r).toMatchObject({ ok: false, code: 'INVALID' });
  });
});
