/**
 * Backup of the person's own files with restic, as their own account: encrypted on this computer, only what changed
 * is uploaded. The repository's address holds a pass for one job; this computer can add copies but not delete any.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import type { BackupRepository, BackupResult, RestoreFileResult } from '@pc/protocol';
import { DriverError } from '../drivers/types';
import { run } from './linux';

const TIMEOUT_MS = 11 * 3_600_000;
/** Things that are rebuilt or fetched again by themselves. `thinclient_drives` is the browser's file transfer. */
const EXCLUDE = ['.cache', '.local/share/Trash', 'thinclient_drives', '.xorgxrdp.*.log', '.xsession-errors*'];

/** Answers of the backup storage that do not change by asking again: no right, or the allowance is used up. */
const REFUSED = /\((401|403|411|507)\b/;

async function restic(r: BackupRepository, args: string[]) {
  const env = {
    ...process.env,
    RESTIC_REPOSITORY: `rest:${r.url}`,
    RESTIC_PASSWORD: r.password,
    RESTIC_PROGRESS_FPS: '0.001',
  };
  const res = await run('nice', ['-n', '19', 'restic', ...args], {
    env,
    timeoutMs: TIMEOUT_MS,
    hopeless: REFUSED,
  });
  if (res.exitCode === 127)
    throw new DriverError('UNSUPPORTED', 'run the compute.kong.ltd installer on that computer again');
  return res;
}

function failure(what: string, stderr: string): DriverError {
  if (stderr.includes('507'))
    return new DriverError('BACKEND', 'the backup storage for this computer is full', 'DISK_FULL');
  const last = stderr.trim().split('\n').at(-1) ?? '';
  return new DriverError('BACKEND', `${what}: ${last.replace(/https?:\/\/\S+/g, 'the backup storage')}`.slice(0, 300));
}

export async function backupFiles(home: string, r: BackupRepository): Promise<BackupResult> {
  if ((await restic(r, ['cat', '--no-lock', 'config'])).exitCode !== 0) {
    const init = await restic(r, ['init']);
    if (init.exitCode !== 0) throw failure('the backup storage did not answer', init.stderr);
  }
  await restic(r, ['unlock']); // left behind when this computer was switched off during a backup
  const exclude = EXCLUDE.flatMap((e) => ['--exclude', path.join(home, e)]);
  const res = await restic(r, ['backup', '--json', '--one-file-system', '--exclude-caches', ...exclude, home]);
  // Exit code 3: some files could not be read (open sockets, other people's files); the copy itself is complete.
  const summary = res.stdout.split('\n').find((l) => l.includes('"message_type":"summary"'));
  if ((res.exitCode !== 0 && res.exitCode !== 3) || !summary) throw failure('the backup did not finish', res.stderr);
  const s = JSON.parse(summary) as { snapshot_id: string; total_bytes_processed: number };
  return { location: s.snapshot_id, sizeBytes: s.total_bytes_processed };
}

/** A folder that does not exist yet: "name", "name (2)", … */
async function newFolder(parent: string, name: string): Promise<string> {
  for (let i = 1; ; i++) {
    const dir = path.join(parent, i === 1 ? name : `${name} (${i})`);
    try {
      await fs.mkdir(dir);
      return dir;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    }
  }
}

async function measure(p: string): Promise<{ bytes: number; items: number }> {
  const st = await fs.lstat(p);
  const total = { bytes: st.isFile() ? st.size : 0, items: 1 };
  if (st.isDirectory())
    for (const name of await fs.readdir(p)) {
      const inner = await measure(path.join(p, name));
      total.bytes += inner.bytes;
      total.items += inner.items;
    }
  return total;
}

/** Puts a file or folder back next to the original, in a new folder; into the home folder when that place is gone. */
export async function restoreFiles(
  home: string,
  r: BackupRepository,
  o: { location: string; path: string; folderName: string },
): Promise<RestoreFileResult> {
  const from = path.posix.dirname(o.path);
  const parent = await fs.realpath(from).catch(() => home);
  const inside = parent === home || parent.startsWith(`${home}/`);
  const target = await newFolder(inside ? parent : home, o.folderName);
  const name = path.posix.basename(o.path).replace(/[\\*?[\]]/g, '\\$&');
  const res = await restic(r, [
    'restore',
    '--no-lock',
    `${o.location}:${from}`,
    '--include',
    `/${name}`,
    '--target',
    target,
  ]);
  const { bytes, items } = await measure(target);
  if (res.exitCode !== 0 || items < 2) {
    await fs.rm(target, { recursive: true, force: true });
    throw res.exitCode === 0
      ? new DriverError('NOT_FOUND', 'that file is not in this copy')
      : failure('the files could not be restored', res.stderr);
  }
  return { restoredTo: target, bytes, items: items - 1 };
}
