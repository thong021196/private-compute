/**
 * The hands and eyes of an AI agent on a Linux desktop. Everything here runs as the person's own Linux account, so
 * Linux itself limits what can be read, written or run. The gateway has already checked the agent's permissions.
 *
 * The screen is the person's xrdp session, the same one they open in the browser. When nobody has signed in since the
 * computer started, that session is started here with a key the installer made (see deploy/install-host-agent.sh).
 */
import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { MAX_FILE_CONTENT, type ToolArgs, type ToolName } from '@pc/protocol';
import { DriverError, sleep } from '../drivers/types';

export const SESSION_KEY = '/var/lib/pc-desktop/session-key';
const MAX_OUTPUT = 256 * 1024;
const SESSION_START_MS = 20_000;

export interface RunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

/** Runs a program without a shell, keeping at most MAX_OUTPUT of each output; the whole process group ends at the time limit. */
export function run(
  file: string,
  args: string[],
  o: {
    env?: NodeJS.ProcessEnv;
    input?: string;
    timeoutMs?: number;
    cwd?: string;
    /** Ends the program as soon as its error output says this (it would go on trying). */
    hopeless?: RegExp;
  } = {},
): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { env: o.env ?? process.env, cwd: o.cwd, detached: true });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let timedOut = false;
    const kill = () => {
      try {
        process.kill(-(child.pid as number), 'SIGKILL');
      } catch {
        /* already gone */
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, o.timeoutMs ?? 20_000);
    const collect = (parts: Buffer[]) => {
      let room = MAX_OUTPUT;
      return (d: Buffer) => {
        if (room > 0) parts.push(d.subarray(0, room));
        room -= d.length;
      };
    };
    child.stdout.on('data', collect(out));
    child.stderr.on('data', collect(err));
    if (o.hopeless) child.stderr.on('data', () => o.hopeless?.test(Buffer.concat(err).toString('utf8')) && kill());
    child.on('error', (e: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      reject(
        e.code === 'ENOENT'
          ? new DriverError('UNSUPPORTED', `${file} is not installed: run the installer on that computer again`)
          : e,
      );
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (timedOut) return reject(new DriverError('TIMEOUT', 'the command took too long and was stopped'));
      resolve({
        exitCode: code ?? 1,
        stdout: Buffer.concat(out).toString('utf8'),
        stderr: Buffer.concat(err).toString('utf8'),
      });
    });
    child.stdin.on('error', () => {}); // the program may end without reading its input
    child.stdin.end(o.input ?? '');
  });
}

/** Key names agents use → X11 names. Any other single character goes by its Unicode number. */
const KEYS: Record<string, string> = {
  ctrl: 'ctrl',
  control: 'ctrl',
  alt: 'alt',
  shift: 'shift',
  win: 'super',
  super: 'super',
  meta: 'super',
  cmd: 'super',
  enter: 'Return',
  return: 'Return',
  esc: 'Escape',
  escape: 'Escape',
  tab: 'Tab',
  space: 'space',
  backspace: 'BackSpace',
  delete: 'Delete',
  del: 'Delete',
  insert: 'Insert',
  home: 'Home',
  end: 'End',
  pageup: 'Prior',
  pagedown: 'Next',
  up: 'Up',
  down: 'Down',
  left: 'Left',
  right: 'Right',
};

export function toXKeys(keys: string[]): string {
  return keys
    .map((k) => {
      const lower = k.toLowerCase();
      if (KEYS[lower]) return KEYS[lower];
      if (/^f([1-9]|1[0-2])$/.test(lower)) return lower.toUpperCase();
      if (/^[a-z0-9]$/i.test(k)) return lower;
      if ([...k].length === 1) return keyName(k);
      throw new DriverError('INVALID', `unknown key "${k}"`);
    })
    .join('+');
}

/** What `xmodmap` needs to put these characters on keys that have none, two on each (the second with Shift). */
export function lettersOnSpareKeys(keymap: string[], letters: string[]): { key: string; letters: string[] }[] {
  const spare = keymap.filter((l) => /^keycode +\d+ =\s*$/.test(l)).map((l) => l.replace(/\s*=\s*$/, ''));
  return spare.map((key, i) => ({ key, letters: letters.slice(2 * i, 2 * i + 2) })).filter((k) => k.letters.length > 0);
}

const keyName = (c: string) => `U${(c.codePointAt(0) as number).toString(16).toUpperCase().padStart(4, '0')}`;

/** Environment of this account's open xrdp desktop, or null when none is open. */
async function openSession(): Promise<NodeJS.ProcessEnv | null> {
  const uid = process.getuid?.();
  for (const pid of await fs.readdir('/proc')) {
    if (!/^\d+$/.test(pid)) continue;
    try {
      if ((await fs.stat(`/proc/${pid}`)).uid !== uid) continue;
      const env = Object.fromEntries(
        (await fs.readFile(`/proc/${pid}/environ`, 'utf8'))
          .split('\0')
          .filter(Boolean)
          .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]),
      );
      // The session bus address is there once the desktop itself runs, not only the login script.
      if (env.XRDP_SESSION && env.DISPLAY && env.DBUS_SESSION_BUS_ADDRESS) return env;
    } catch {
      /* the process ended meanwhile, or is not ours to read */
    }
  }
  return null;
}

export type ToolCall = { [K in ToolName]: { tool: K; args: ToolArgs[K] } }[ToolName];

const BUTTONS = { left: '1', middle: '2', right: '3' } as const;

export class LinuxDesktop {
  private starting: Promise<NodeJS.ProcessEnv> | null = null;
  /** Characters that have got a key, with its line in the keymap. */
  private readonly onKeys = new Map<string, string>();

  constructor(readonly home = os.homedir()) {}

  async action(call: ToolCall): Promise<unknown> {
    switch (call.tool) {
      case 'screenshot':
        return this.screenshot();
      case 'click': {
        const { x, y, button = 'left', double } = call.args;
        const times = double ? ['--repeat', '2', '--delay', '80'] : [];
        await this.xdotool(['mousemove', '--sync', String(x), String(y), 'click', ...times, BUTTONS[button]]);
        return { clicked: { x, y, button } };
      }
      case 'type_text': {
        const { text } = call.args;
        const body = text.replace(/\n+$/, ''); // xdotool drops a line break at the very end: press Enter for those
        await this.putOnKeys(body);
        if (body) await this.xdotool(['type', '--delay', '8', '--file', '-'], body);
        for (let i = body.length; i < text.length; i++) await this.xdotool(['key', 'Return']);
        return { typed: [...text].length };
      }
      case 'press_keys':
        await this.putOnKeys(call.args.keys.filter((k) => [...k].length === 1).join(''));
        await this.xdotool(['key', toXKeys(call.args.keys)]);
        return { pressed: call.args.keys };
      case 'open_url': {
        const r = await run('xdg-open', [call.args.url], { env: await this.session() });
        if (r.exitCode !== 0) throw new DriverError('BACKEND', 'no web browser could be opened on this computer');
        return { opened: call.args.url };
      }
      case 'list_files':
        return this.list(call.args.path);
      case 'read_file':
        return this.read(call.args.path);
      case 'write_file':
        return this.write(call.args.path, call.args.content);
      case 'move_to_trash': {
        const r = await run('gio', ['trash', '--', await this.resolve(call.args.path)]);
        if (r.exitCode !== 0) throw new DriverError('BACKEND', r.stderr.trim() || 'could not move it to the trash');
        return { path: call.args.path, trashed: true };
      }
      case 'run_command': {
        const env = (await openSession()) ?? process.env;
        const timeoutMs = (call.args.timeoutSec ?? 30) * 1000;
        return run('/bin/bash', ['-c', call.args.command], { env, cwd: this.home, timeoutMs });
      }
    }
  }

  // ---------- screen ----------
  private async session(): Promise<NodeJS.ProcessEnv> {
    const open = await openSession();
    if (open) return open;
    this.starting ??= this.startSession().finally(() => {
      this.starting = null;
    });
    return this.starting;
  }

  private async startSession(): Promise<NodeJS.ProcessEnv> {
    const key = await fs.readFile(SESSION_KEY, 'utf8').catch(() => {
      throw new DriverError('NOT_RUNNING', 'nobody has signed in to this computer yet: open its screen once');
    });
    // Same colour depth as a browser session, so that the person later gets this very desktop.
    const args = ['-s', '127.0.0.1', '-F', '0', '-g', '1440x900', '-b', '24', os.userInfo().username];
    const r = await run('xrdp-sesrun', args, { input: key.trim() });
    if (r.exitCode !== 0) throw new DriverError('BACKEND', 'the desktop could not be started');
    for (const end = Date.now() + SESSION_START_MS; Date.now() < end; await sleep(300)) {
      const env = await openSession();
      if (!env) continue;
      // A slow computer shows a black screen for a while: wait for the panel, but not for ever (it may have none).
      const panel = ['-u', String(process.getuid?.()), '-x', 'xfce4-panel'];
      for (const last = Date.now() + 15_000; Date.now() < last; await sleep(500))
        if ((await run('pgrep', panel)).exitCode === 0) break;
      await sleep(3000); // and for the icons
      return env;
    }
    throw new DriverError('TIMEOUT', 'the desktop did not start in time');
  }

  private xdotool(args: string[], input?: string) {
    return this.onScreen('xdotool', args, input);
  }

  private async onScreen(program: string, args: string[], input?: string): Promise<string> {
    const env = { ...(await this.session()), LC_ALL: 'C.UTF-8' }; // text arrives as UTF-8 whatever the desktop's language
    const r = await run(program, args, { env, input, timeoutMs: 200_000 });
    if (r.exitCode !== 0) throw new DriverError('BACKEND', r.stderr.trim() || 'the screen did not accept the input');
    return r.stdout;
  }

  /**
   * Accented letters are on no key. Left to itself xdotool puts one after the other on the same spare key as it goes,
   * and a program that is slow to look finds the wrong letter or none. So they get keys of their own, which stay.
   */
  private async putOnKeys(text: string) {
    const letters = [...new Set(text)].filter((c) => c > '\x7f');
    if (letters.length === 0) return;
    const keymap = async () => (await this.onScreen('xmodmap', ['-pke'])).split('\n');
    const before = await keymap();
    // Opening the computer in another window sets up its keys afresh.
    for (const [c, line] of this.onKeys) if (!before.includes(line)) this.onKeys.delete(c);
    const added = lettersOnSpareKeys(
      before,
      letters.filter((c) => !this.onKeys.has(c)),
    );
    if (added.length === 0) return;
    await this.onScreen(
      'xmodmap',
      ['-'],
      added.map((k) => `${k.key} = ${k.letters.map(keyName).join(' ')}\n`).join(''),
    );
    const after = await keymap();
    for (const k of added)
      for (const c of k.letters) this.onKeys.set(c, after.find((l) => l.startsWith(`${k.key} =`)) ?? '');
  }

  private async screenshot() {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pc-screen-'));
    try {
      const file = path.join(dir, 'screen.png');
      const r = await run('scrot', ['--pointer', '--silent', file], { env: await this.session() });
      if (r.exitCode !== 0)
        throw new DriverError('BACKEND', r.stderr.trim() || 'could not take a picture of the screen');
      return { mimeType: 'image/png', data: await fs.readFile(file, 'base64') };
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }

  // ---------- files ----------
  /**
   * Permissions are granted by path. A link on the way would lead somewhere else than the path that was checked,
   * so it is refused.
   */
  private async resolve(agentPath: string, create = false): Promise<string> {
    const home = await fs.realpath(this.home);
    const full =
      agentPath === '~' ? home : agentPath.startsWith('~/') ? path.join(home, agentPath.slice(2)) : agentPath;
    let existing = full;
    for (;;) {
      const real = await fs.realpath(existing).catch((e: NodeJS.ErrnoException) => {
        if (e.code !== 'ENOENT') throw e;
        return null;
      });
      if (real === existing) break;
      if (real !== null) throw new DriverError('DENIED', 'the path goes through a link: use the real path');
      if (!create || (await fs.lstat(existing).catch(() => null)))
        throw new DriverError('NOT_FOUND', `no such file or folder: ${agentPath}`);
      existing = path.dirname(existing);
    }
    return full;
  }

  private async list(p: string) {
    const dir = await this.resolve(p);
    const names = await fs.readdir(dir, { withFileTypes: true }).catch((e: NodeJS.ErrnoException) => {
      throw e.code === 'ENOTDIR' ? new DriverError('INVALID', 'that is a file, not a folder') : e;
    });
    const entries = await Promise.all(
      names.map(async (d) => {
        const st = await fs.lstat(path.join(dir, d.name)).catch(() => null);
        return {
          name: d.name,
          type: d.isDirectory() ? 'dir' : d.isFile() ? 'file' : 'other',
          size: st?.size ?? 0,
          modifiedAt: (st?.mtime ?? new Date(0)).toISOString(),
        };
      }),
    );
    return { path: p, entries: entries.sort((x, y) => x.name.localeCompare(y.name)) };
  }

  private async read(p: string) {
    const f = await fs.open(await this.resolve(p), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const st = await f.stat();
      if (!st.isFile()) throw new DriverError('INVALID', 'that is not a file');
      if (st.size > MAX_FILE_CONTENT) throw new DriverError('INVALID', 'file is larger than 1 MiB');
      const content = await f.readFile('utf8');
      return { path: p, content, size: st.size };
    } finally {
      await f.close();
    }
  }

  private async write(p: string, content: string) {
    const file = await this.resolve(p, true);
    await fs.mkdir(path.dirname(file), { recursive: true });
    const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW;
    await fs.writeFile(file, content, { flag: flags });
    return { path: p, bytes: Buffer.byteLength(content) };
  }
}
