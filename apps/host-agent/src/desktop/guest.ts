/**
 * `pc-host guest`: how the server's agent works inside an Ubuntu computer made from our template. The QEMU guest agent
 * (Proxmox VE) or Incus runs it as root with one request on standard input (base64 of JSON) and reads the answer the
 * same way back. What an AI agent does, and file backups, are passed on to the account's own desktop service; root only
 * sets the password and unpacks files.
 */
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { DriverError, type GuestAccount } from '../drivers/types';
import { SESSION_KEY } from './linux';
import { type Answer, answerWith, askDesktop, DESKTOP_SOCKET, type DesktopRequest } from './socket';

export type GuestRequest =
  | ({ do: 'account' } & GuestAccount)
  | DesktopRequest
  /** `file`: base64 of a tar with the item. `path`: where the item was in this computer. */
  | { do: 'unpack'; file: string; path: string; folderName: string };

function command(cmd: string, args: string[], input: string | Buffer, owner?: { uid: number; gid: number }) {
  return new Promise<string>((resolve, reject) => {
    const p = spawn(cmd, args, { ...owner, cwd: '/' });
    let out = '';
    let err = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (err += d));
    p.stdin.on('error', () => undefined); // the exit code tells what happened
    p.on('error', reject);
    p.on('close', (code) =>
      code === 0 ? resolve(out) : reject(new DriverError('BACKEND', err.trim().slice(0, 300) || `${cmd} failed`)),
    );
    p.stdin.end(input);
  });
}

/** Runs as the owner of the folder: makes a new folder in it, unpacks there and prints its name, size and item count. */
const UNPACK = `set -e
folder="$1/$2"; n=2
while [ -e "$folder" ]; do folder="$1/$2 ($n)"; n=$((n + 1)); done
mkdir "$folder"
tar -xf - -C "$folder"
printf '%s\\0%s\\0%s' "$folder" "$(du -sb "$folder" | cut -f1)" "$(find "$folder" -type f | wc -l)"`;

async function unpack(r: { file: string; path: string; folderName: string }) {
  if (path.basename(r.folderName) !== r.folderName) throw new DriverError('INVALID', 'invalid folder name');
  const parent = path.dirname(path.normalize(r.path));
  const st = await fs.stat(parent).catch(() => null);
  if (!st?.isDirectory()) throw new DriverError('NOT_FOUND', `the folder ${parent} no longer exists`);
  const archive = Buffer.from(await fs.readFile(r.file, 'utf8'), 'base64');
  await fs.rm(r.file);
  const out = await command('/bin/sh', ['-c', UNPACK, 'sh', parent, r.folderName], archive, st);
  const [folder = '', bytes, items] = out.split('\0');
  return { restoredTo: path.join(folder, path.basename(r.path)), bytes: Number(bytes), items: Number(items) };
}

async function handle(request: GuestRequest, socketPath: string): Promise<unknown> {
  switch (request.do) {
    case 'account':
      await command('chpasswd', [], `${request.username}:${request.password}\n`);
      // Empty in the template, so that no computer made from it can sign in to another one.
      await fs.writeFile(SESSION_KEY, randomBytes(24).toString('hex'));
      // A clock that shows UTC is no reason to do without the computer.
      if (request.timeZone) await command('timedatectl', ['set-timezone', request.timeZone], '').catch(() => undefined);
      return null;
    case 'action':
    case 'backup':
    case 'restore':
      return askDesktop(request, socketPath);
    case 'unpack':
      return unpack(request);
  }
}

export async function answerGuest(input: string, socketPath = DESKTOP_SOCKET): Promise<string> {
  const a: Answer = await answerWith(async () =>
    handle(JSON.parse(Buffer.from(input, 'base64').toString('utf8')) as GuestRequest, socketPath),
  );
  return Buffer.from(JSON.stringify(a)).toString('base64');
}
