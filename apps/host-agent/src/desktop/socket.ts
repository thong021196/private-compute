/**
 * How the agent (account `pc-host`, sandboxed) asks the person's own account to act: a socket that only `pc-host` may
 * open, one request and one answer per connection, JSON. systemd creates the socket and starts the service on demand.
 */
import net from 'node:net';
import { type BackupRepository, isToolName, type ToolName, toolSchemas } from '@pc/protocol';
import { DriverError, errorCodeOf } from '../drivers/types';
import { backupFiles, restoreFiles } from './files-backup';
import { LinuxDesktop, type ToolCall } from './linux';

export const DESKTOP_SOCKET = '/run/pc-desktop.sock';
const MAX_BYTES = 16 * 1024 * 1024;

export type DesktopRequest =
  | { do: 'action'; tool: ToolName; args: unknown }
  | { do: 'backup'; repository: BackupRepository }
  | { do: 'restore'; repository: BackupRepository; location: string; path: string; folderName: string };

export type Answer = { ok: true; data: unknown } | { ok: false; code: DriverError['code']; error: string };

const readAll = (s: net.Socket) =>
  new Promise<string>((resolve, reject) => {
    const parts: Buffer[] = [];
    let bytes = 0;
    s.on('data', (d) => {
      bytes += d.length;
      if (bytes > MAX_BYTES) s.destroy(new Error('message too large'));
      else parts.push(d);
    });
    s.on('end', () => resolve(Buffer.concat(parts).toString('utf8')));
    s.on('error', reject);
    s.on('close', () => reject(new Error('connection closed')));
  });

const CODES: Partial<Record<ReturnType<typeof errorCodeOf>, DriverError['code']>> = {
  PERMISSION_DENIED: 'DENIED',
  NOT_FOUND: 'NOT_FOUND',
};
const DENIED = 'this computer’s account may not do that';

/** Runs `work` and turns its result or its error into an answer. */
export async function answerWith(work: () => Promise<unknown>): Promise<Answer> {
  try {
    return { ok: true, data: await work() };
  } catch (e) {
    if (e instanceof DriverError) return { ok: false, code: e.code, error: e.message };
    const code = CODES[errorCodeOf(e)] ?? 'BACKEND';
    return { ok: false, code, error: code === 'DENIED' ? DENIED : (e as Error).message };
  }
}

export function openAnswer(text: string): unknown {
  const a = JSON.parse(text) as Answer;
  if (a.ok) return a.data;
  throw new DriverError(a.code, a.error);
}

async function carryOut(desktop: LinuxDesktop, req: DesktopRequest): Promise<unknown> {
  if (req.do === 'backup') return backupFiles(desktop.home, req.repository);
  if (req.do === 'restore') return restoreFiles(desktop.home, req.repository, req);
  const { tool, args } = req;
  if (!isToolName(tool)) throw new DriverError('UNSUPPORTED', `unknown tool ${tool}`);
  return desktop.action({ tool, args: toolSchemas[tool].parse(args) } as ToolCall);
}

/** Serves on a path (tests) or on the socket systemd passes as descriptor 3. */
export function serveDesktop(listen: { path: string } | { fd: 3 }, desktop = new LinuxDesktop()): net.Server {
  const server = net.createServer({ allowHalfOpen: true }, (s) => {
    readAll(s)
      .then((text) => answerWith(async () => carryOut(desktop, JSON.parse(text) as DesktopRequest)))
      .then((a) => s.end(JSON.stringify(a)))
      .catch(() => s.destroy());
  });
  return server.listen(listen);
}

export async function askDesktop(request: DesktopRequest, socketPath = DESKTOP_SOCKET): Promise<unknown> {
  const s = net.connect({ path: socketPath, allowHalfOpen: true });
  const reply = readAll(s).catch((e: NodeJS.ErrnoException) => {
    throw e.code === 'ENOENT' || e.code === 'ECONNREFUSED'
      ? new DriverError('UNSUPPORTED', 'run the compute.kong.ltd installer on that computer again to update it')
      : new DriverError('BACKEND', 'the desktop service on that computer did not answer');
  });
  s.end(JSON.stringify(request));
  return openAnswer(await reply);
}
