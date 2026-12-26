/**
 * Storage side of the file backups of added computers (core: computer-backup.ts).
 *
 *   ALL /v1/computer-backups/:id/*   restic's REST protocol, Basic auth with the pass of one job
 *
 * Requests go on to `rclone serve restic --append-only` on this server, which writes to PC_BACKUP_REMOTE. Listing
 * folders, dropping old copies and deleting repositories happen here with restic itself: a computer may only add.
 */
import { spawn } from 'node:child_process';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { ComputerBackups, Repository } from '@pc/core';
import type { BackupEntry } from '@pc/protocol';
import type { FastifyInstance } from 'fastify';
import { errInfo, type Log } from './log';
import type { Metrics } from './metrics';

/** Files restic keeps: `config`, and folders of files named by their SHA-256. */
const FILE = /^(config|(data|keys|locks|snapshots|index)\/([0-9a-f]{64})?)$/;
const MAX_UPLOAD = 256 * 1024 * 1024;
const KEEP = ['--keep-daily', '7', '--keep-weekly', '5', '--keep-monthly', '6'];
const TIDY_TIMEOUT_MS = 60 * 60_000;

export class ComputerBackupStore {
  private tidying: Promise<void> | null = null;

  constructor(
    private readonly core: ComputerBackups,
    private readonly opts: { remote: string; storeUrl: string },
    private readonly log: Log,
    private readonly metrics: Metrics,
  ) {}

  registerRoutes(app: FastifyInstance): void {
    app.register(async (scope) => {
      // Bodies are passed on as they arrive, never kept in memory.
      scope.removeAllContentTypeParsers();
      scope.addContentTypeParser('*', (_req, _payload, done) => done(null));
      scope.route<{ Params: { id: string; '*': string }; Querystring: { create?: string } }>({
        method: ['GET', 'HEAD', 'POST', 'DELETE'],
        url: '/v1/computer-backups/:id/*',
        exposeHeadRoute: false,
        bodyLimit: MAX_UPLOAD,
        handler: async (req, reply) => {
          const { id, '*': file } = req.params;
          const basic = Buffer.from((req.headers.authorization ?? '').replace(/^Basic /i, ''), 'base64').toString();
          const access = this.core.check(basic.slice(basic.indexOf(':') + 1), id);
          if (!access) return reply.code(401).header('www-authenticate', 'Basic realm="backup"').send();
          const create = req.method === 'POST' && file === '' && req.query.create === 'true';
          if (!create && !FILE.test(file)) return reply.code(404).send();
          const isLock = file.startsWith('locks/');
          if (req.method === 'DELETE' && !isLock) return reply.code(403).send();
          if (req.method !== 'GET' && req.method !== 'HEAD' && !access.write) return reply.code(403).send();
          if (req.method === 'POST' && !create) {
            const size = Number(req.headers['content-length']);
            if (!(size >= 0 && size <= MAX_UPLOAD)) return reply.code(411).send();
            if (!(await this.core.charge(id, size))) {
              this.metrics.inc('pc_gateway_computer_backup_full_total', 'Uploads refused: storage allowance used up');
              return reply.code(507).send('storage allowance used up');
            }
          }
          const { accept, range, 'content-type': type, 'content-length': length } = req.headers;
          const headers = Object.fromEntries(
            Object.entries({ accept, range, 'content-type': type, 'content-length': length }).filter(([, v]) => v),
          );
          const target = `${this.opts.storeUrl}/${access.orgId}/${id}/${file}${create ? '?create=true' : ''}`;
          const upstream = await new Promise<http.IncomingMessage>((resolve, reject) => {
            const out = http.request(target, { method: req.method, headers, timeout: 120_000 }, resolve);
            out.on('error', reject);
            out.on('timeout', () => out.destroy(new Error('backup storage timed out')));
            req.raw.on('aborted', () => out.destroy());
            req.raw.pipe(out);
          }).catch((e) => {
            this.log.error(errInfo(e), 'backup storage failed');
            return null;
          });
          if (!upstream) return reply.code(502).send();
          for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges']) {
            const v = upstream.headers[h];
            if (v) reply.header(h, v);
          }
          reply.code(upstream.statusCode ?? 502);
          if (req.method === 'HEAD') {
            upstream.resume();
            return reply.send();
          }
          return reply.send(upstream);
        },
      });
    });
  }

  /** One folder of one copy; null when there is no such copy. */
  async list(orgId: string, machineId: string, snapshot: string, dir: string): Promise<BackupEntry[] | null> {
    const repository = await this.core.find(orgId, machineId);
    if (!repository || !/^[0-9a-f]{8,64}$/.test(snapshot)) return null;
    const out = await this.restic(repository, ['ls', '--no-lock', '--json', snapshot, dir], 25_000);
    return out
      .split('\n')
      .filter((l) => l.includes('"struct_type":"node"'))
      .map((l) => JSON.parse(l) as { name: string; type: string; path: string; size?: number; mtime?: string })
      .filter((n) => path.posix.dirname(n.path) === dir)
      .map((n) => ({
        name: n.name,
        type: n.type === 'dir' || n.type === 'file' ? n.type : 'other',
        size: n.size ?? 0,
        modifiedAt: n.mtime ? new Date(n.mtime).toISOString() : null,
        path: n.path,
      }));
  }

  /** Works through the chores that are due, one at a time, without holding up the maintenance pass. */
  tidy(): Promise<void> {
    this.tidying ??= this.runChores()
      .catch((e) => this.log.error(errInfo(e), 'tidying computer backups failed'))
      .finally(() => {
        this.tidying = null;
      });
    return this.tidying;
  }

  private async runChores() {
    for (;;) {
      const chore = await this.core.nextChore();
      if (!chore) return;
      const { repository } = chore;
      if (chore.delete) {
        await this.run('rclone', ['purge', '--config', '/dev/null', this.folder(repository)], {}, TIDY_TIMEOUT_MS);
        await this.core.finishChore(repository.id, null);
        continue;
      }
      // Copies are not made for hours at a time, so a lock found here was left by a computer that went away.
      await this.restic(repository, ['unlock'], TIDY_TIMEOUT_MS);
      await this.restic(repository, ['forget', '--group-by', '', ...KEEP, '--prune'], TIDY_TIMEOUT_MS);
      const stats = await this.restic(repository, ['stats', '--mode', 'raw-data', '--json'], TIDY_TIMEOUT_MS);
      const snapshots = await this.restic(repository, ['snapshots', '--json'], TIDY_TIMEOUT_MS);
      await this.core.finishChore(repository.id, {
        bytes: Number(JSON.parse(stats).total_size) || 0,
        snapshots: (JSON.parse(snapshots) as { id: string }[]).map((s) => s.id),
      });
    }
  }

  private folder = (r: Repository) => `${this.opts.remote.replace(/\/+$/, '')}/${r.orgId}/${r.id}`;

  private restic(r: Repository, args: string[], timeoutMs: number): Promise<string> {
    const rclone = 'rclone.args=serve restic --stdio --config /dev/null';
    return this.run(
      'restic',
      ['-o', rclone, '--cache-dir', path.join(os.tmpdir(), 'restic-cache'), '--cleanup-cache', ...args],
      { RESTIC_REPOSITORY: `rclone:${this.folder(r)}`, RESTIC_PASSWORD: r.password },
      timeoutMs,
    );
  }

  private run(file: string, args: string[], env: Record<string, string>, timeout: number): Promise<string> {
    return new Promise((resolve, reject) => {
      const child = spawn(file, args, { env: { ...process.env, ...env }, timeout, stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      let err = '';
      child.stdout.setEncoding('utf8').on('data', (d: string) => {
        out += d;
      });
      child.stderr.setEncoding('utf8').on('data', (d: string) => {
        err = (err + d).slice(-2000);
      });
      child.on('error', reject);
      child.on('close', (code) => (code === 0 ? resolve(out) : reject(new Error(`${file} ${args.at(-1)}: ${err}`))));
    });
  }
}
