import fs from 'node:fs/promises';
import type net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { type ToolName, toolTimeoutMs } from '@pc/protocol';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { LinuxDesktop, lettersOnSpareKeys, run, toXKeys } from '../src/desktop/linux';
import { askDesktop, serveDesktop } from '../src/desktop/socket';

let dir: string;
let home: string;
let server: net.Server;
const ask = (tool: ToolName, args: unknown = {}) => askDesktop({ do: 'action', tool, args }, `${dir}/s.sock`);

beforeAll(async () => {
  dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'pc-desktop-test-')));
  home = path.join(dir, 'home');
  await fs.mkdir(path.join(home, 'Documents'), { recursive: true });
  await fs.writeFile(path.join(home, 'secret.txt'), 'secret');
  await fs.symlink(home, path.join(home, 'Documents/link'));
  await fs.symlink(path.join(home, 'secret.txt'), path.join(home, 'Documents/alias.txt'));
  server = serveDesktop({ path: `${dir}/s.sock` }, new LinuxDesktop(home));
});
afterAll(async () => {
  server.close();
  await fs.rm(dir, { recursive: true, force: true });
});

describe('AI agent actions on an Ubuntu computer', () => {
  it('writes, lists and reads files below ~', async () => {
    await ask('write_file', { path: '~/Documents/quý 4/báo cáo.txt', content: 'đủ\n' });
    expect(await fs.readFile(path.join(home, 'Documents/quý 4/báo cáo.txt'), 'utf8')).toBe('đủ\n');
    expect(await ask('read_file', { path: '~/Documents/quý 4/báo cáo.txt' })).toMatchObject({
      content: 'đủ\n',
      size: 6,
    });
    expect(await ask('list_files', { path: '~/Documents/quý 4' })).toMatchObject({
      entries: [{ name: 'báo cáo.txt', type: 'file', size: 6 }],
    });
  });

  it('never follows a link out of the folder that was allowed', async () => {
    for (const [tool, args] of [
      ['read_file', { path: '~/Documents/link/secret.txt' }],
      ['read_file', { path: '~/Documents/alias.txt' }],
      ['write_file', { path: '~/Documents/alias.txt', content: 'x' }],
      ['write_file', { path: '~/Documents/link/new/file.txt', content: 'x' }],
      ['list_files', { path: '~/Documents/link' }],
      ['move_to_trash', { path: '~/Documents/link/secret.txt' }],
    ] as const)
      await expect(ask(tool, args), JSON.stringify(args)).rejects.toMatchObject({ code: 'DENIED' });
    expect(await fs.readFile(path.join(home, 'secret.txt'), 'utf8')).toBe('secret');
  });

  it('answers with a clear error for missing, unsuitable and oversized files', async () => {
    await expect(ask('read_file', { path: '~/none.txt' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(ask('read_file', { path: '~/Documents' })).rejects.toMatchObject({ code: 'INVALID' });
    await expect(ask('list_files', { path: '~/secret.txt' })).rejects.toMatchObject({ code: 'INVALID' });
    await fs.writeFile(path.join(home, 'big'), Buffer.alloc(1024 * 1024 + 1));
    await expect(ask('read_file', { path: '~/big' })).rejects.toMatchObject({ code: 'INVALID' });
  });

  it('runs commands in the home folder, bounded in time and output', async () => {
    expect(await ask('run_command', { command: 'pwd; echo no >&2; exit 3' })).toEqual({
      exitCode: 3,
      stdout: `${home}\n`,
      stderr: 'no\n',
    });
    const long = (await ask('run_command', { command: 'yes | head -c 5000000' })) as { stdout: string };
    expect(long.stdout.length).toBe(256 * 1024);
    const started = Date.now();
    await expect(ask('run_command', { command: 'sleep 60 & sleep 60', timeoutSec: 1 })).rejects.toMatchObject({
      code: 'TIMEOUT',
    });
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it('says what to do when the desktop service or a program is missing', async () => {
    await expect(askDesktop({ do: 'action', tool: 'screenshot', args: {} }, `${dir}/none.sock`)).rejects.toMatchObject({
      code: 'UNSUPPORTED',
    });
    await expect(run('no-such-program', [])).rejects.toMatchObject({ code: 'UNSUPPORTED' });
  });

  it('gives accented letters spare keys, two on each, and never touches a key that is in use', () => {
    const keymap = ['keycode  38 = a A a A', 'keycode  92 =', 'keycode  93 = ', 'keycode 100 = Henkan_Mode', ''];
    expect(lettersOnSpareKeys(keymap, ['á', 'ấ', '₫'])).toEqual([
      { key: 'keycode  92', letters: ['á', 'ấ'] },
      { key: 'keycode  93', letters: ['₫'] },
    ]);
    expect(lettersOnSpareKeys(keymap, [])).toEqual([]);
  });

  it('maps key names to X11', () => {
    expect(toXKeys(['Ctrl', 'Shift', 's'])).toBe('ctrl+shift+s');
    expect(toXKeys(['enter'])).toBe('Return');
    expect(toXKeys(['f5'])).toBe('F5');
    expect(toXKeys(['+'])).toBe('U002B');
    expect(() => toXKeys(['nope'])).toThrow('unknown key');
  });

  it('waits as long as the work may take', () => {
    expect(toolTimeoutMs('screenshot', {}, 30_000)).toBe(30_000);
    expect(toolTimeoutMs('run_command', { timeoutSec: 120 }, 30_000)).toBe(125_000);
    expect(toolTimeoutMs('type_text', { text: 'x'.repeat(10_000) }, 30_000)).toBe(200_000);
  });
});
