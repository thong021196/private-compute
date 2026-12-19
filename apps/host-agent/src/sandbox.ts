/**
 * Per-VM sandbox used by the mock driver: agent paths (Windows or POSIX style) are mapped
 * into a directory on disk. The gateway already authorised the (normalised) path against the
 * agent's scopes; this is defence in depth so that nothing ever escapes the VM's root, even via
 * `..` or symlinks planted inside the sandbox.
 */
import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { MAX_FILE_CONTENT, normalizeAgentPath } from '@pc/protocol';

export class SandboxError extends Error {
  constructor(
    public code: 'NOT_FOUND' | 'ESCAPE' | 'NOT_A_FILE' | 'NOT_A_DIR' | 'TOO_LARGE' | 'INVALID_PATH',
    message: string,
  ) {
    super(message);
    this.name = 'SandboxError';
  }
}

export interface FileEntry {
  name: string;
  type: 'file' | 'dir' | 'other';
  size: number;
  modifiedAt: string;
}

export class Sandbox {
  readonly root: string;
  readonly fsRoot: string;
  readonly trashRoot: string;

  constructor(root: string) {
    this.root = path.resolve(root);
    this.fsRoot = path.join(this.root, 'fs');
    this.trashRoot = path.join(this.root, 'trash');
  }

  async init(seedDirs: string[] = []): Promise<void> {
    await fs.mkdir(this.fsRoot, { recursive: true });
    await fs.mkdir(this.trashRoot, { recursive: true });
    for (const d of seedDirs) await fs.mkdir(await this.resolve(d, { forCreate: true }), { recursive: true });
  }

  /** Maps an agent path to a host path inside fsRoot. */
  map(agentPath: string): string {
    let norm: ReturnType<typeof normalizeAgentPath>;
    try {
      norm = normalizeAgentPath(agentPath);
    } catch (e) {
      throw new SandboxError('INVALID_PATH', (e as Error).message);
    }
    const segments =
      norm.style === 'win'
        ? [norm.path.charAt(0).toUpperCase(), ...norm.path.slice(3).split('\\')]
        : norm.path.slice(1).split('/');
    const clean = segments.filter((s) => s.length > 0);
    if (clean.some((s) => s === '..' || s === '.')) throw new SandboxError('ESCAPE', 'path escapes the machine');
    const target = path.join(this.fsRoot, ...clean);
    if (target !== this.fsRoot && !target.startsWith(this.fsRoot + path.sep)) {
      throw new SandboxError('ESCAPE', 'path escapes the machine');
    }
    return target;
  }

  /**
   * Resolves symlinks of the deepest existing ancestor and verifies the real path is still
   * inside the sandbox.
   */
  async resolve(agentPath: string, opts: { forCreate?: boolean } = {}): Promise<string> {
    const target = this.map(agentPath);
    const realRoot = await fs.realpath(this.fsRoot);
    let existing = target;
    const rest: string[] = [];
    for (;;) {
      try {
        const real = await fs.realpath(existing);
        const full = path.join(real, ...rest);
        if (full !== realRoot && !full.startsWith(realRoot + path.sep)) {
          throw new SandboxError('ESCAPE', 'path escapes the machine');
        }
        if (rest.length > 0 && !opts.forCreate) throw new SandboxError('NOT_FOUND', 'no such file or folder');
        return full;
      } catch (e) {
        if (e instanceof SandboxError) throw e;
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
        const parent = path.dirname(existing);
        if (parent === existing) throw new SandboxError('NOT_FOUND', 'no such file or folder');
        rest.unshift(path.basename(existing));
        existing = parent;
      }
    }
  }

  async list(agentPath: string): Promise<FileEntry[]> {
    const dir = await this.resolve(agentPath);
    const st = await fs.stat(dir);
    if (!st.isDirectory()) throw new SandboxError('NOT_A_DIR', 'not a folder');
    const names = await fs.readdir(dir);
    const out: FileEntry[] = [];
    for (const name of names.sort((a, b) => a.localeCompare(b))) {
      const s = await fs.lstat(path.join(dir, name));
      out.push({
        name,
        type: s.isDirectory() ? 'dir' : s.isFile() ? 'file' : 'other',
        size: s.isFile() ? s.size : 0,
        modifiedAt: s.mtime.toISOString(),
      });
    }
    return out;
  }

  async read(agentPath: string): Promise<{ content: string; size: number }> {
    const file = await this.resolve(agentPath);
    const st = await fs.stat(file);
    if (!st.isFile()) throw new SandboxError('NOT_A_FILE', 'not a file');
    if (st.size > MAX_FILE_CONTENT) throw new SandboxError('TOO_LARGE', 'file is larger than 1 MiB');
    // O_NOFOLLOW guards against a symlink swapped in after resolve().
    const fh = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const content = await fh.readFile('utf8');
      return { content, size: st.size };
    } finally {
      await fh.close();
    }
  }

  async write(agentPath: string, content: string): Promise<{ bytes: number }> {
    const bytes = Buffer.byteLength(content, 'utf8');
    if (bytes > MAX_FILE_CONTENT) throw new SandboxError('TOO_LARGE', 'content is larger than 1 MiB');
    const file = await this.resolve(agentPath, { forCreate: true });
    if (file === (await fs.realpath(this.fsRoot))) throw new SandboxError('NOT_A_FILE', 'not a file');
    await fs.mkdir(path.dirname(file), { recursive: true });
    try {
      const st = await fs.lstat(file);
      if (!st.isFile()) throw new SandboxError('NOT_A_FILE', 'not a file');
    } catch (e) {
      if (e instanceof SandboxError) throw e;
    }
    const fh = await fs.open(
      file,
      constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | (constants.O_NOFOLLOW ?? 0),
      0o644,
    );
    try {
      await fh.writeFile(content, 'utf8');
    } finally {
      await fh.close();
    }
    return { bytes };
  }

  /** Moves a file or folder into the VM's trash (never deletes). */
  async trash(agentPath: string): Promise<{ trashedAs: string }> {
    const src = await this.resolve(agentPath);
    if (src === (await fs.realpath(this.fsRoot))) throw new SandboxError('ESCAPE', 'cannot trash the root');
    const name = `${new Date().toISOString().replace(/[:.]/g, '-')}-${path.basename(src)}`;
    await fs.rename(src, path.join(this.trashRoot, name));
    return { trashedAs: name };
  }

  async sizeBytes(): Promise<number> {
    let total = 0;
    const walk = async (dir: string) => {
      for (const e of await fs.readdir(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) await walk(p);
        else if (e.isFile()) total += (await fs.stat(p)).size;
      }
    };
    await walk(this.root);
    return total;
  }

  async destroy(): Promise<void> {
    await fs.rm(this.root, { recursive: true, force: true });
  }
}
