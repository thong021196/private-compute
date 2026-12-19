/**
 * Safe PowerShell script construction and execution.
 *
 * Every dynamic value is emitted as a single-quoted literal (no variable expansion, no
 * sub-expressions). PowerShell treats U+2018/U+2019/U+201A/U+201B as single quotes too, so all of
 * them are doubled. Scripts run via `-EncodedCommand` (UTF-16LE base64), so nothing is ever
 * interpreted by cmd.exe or by the PowerShell command-line parser.
 */
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const SINGLE_QUOTES = /['\u2018\u2019\u201A\u201B]/g;

/** Quotes a string as a PowerShell single-quoted literal. Rejects NUL. */
export function psQuote(value: string): string {
  if (value.includes('\0')) throw new Error('NUL is not allowed in PowerShell arguments');
  return `'${value.replace(SINGLE_QUOTES, (q) => q + q)}'`;
}

/** Emits an integer literal (throws on non-integers so nothing else can be smuggled in). */
export function psInt(value: number): string {
  if (!Number.isSafeInteger(value)) throw new Error(`not an integer: ${value}`);
  return String(value);
}

/** Validates a VM name we generated ourselves (defence in depth). */
export function psVmName(name: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/.test(name)) throw new Error(`invalid VM name "${name}"`);
  return psQuote(name);
}

export interface PsResult {
  code: number;
  stdout: string;
  stderr: string;
}

export type PsExecutor = (script: string, opts?: { timeoutMs?: number }) => Promise<PsResult>;

export function encodeCommand(script: string): string {
  return Buffer.from(script, 'utf16le').toString('base64');
}

/** Windows limits a command line to 32,767 chars: longer scripts go through a private temp .ps1 file. */
export const MAX_ENCODED_COMMAND = 8000;

/** Default executor: powershell.exe (or pwsh) with -EncodedCommand, or -File for long scripts. */
export function createPowerShellExecutor(exe = process.env.PC_POWERSHELL ?? 'powershell.exe'): PsExecutor {
  return (script, opts = {}) =>
    new Promise((resolve, reject) => {
      const prelude =
        "$ErrorActionPreference = 'Stop'; $ProgressPreference = 'SilentlyContinue'; [Console]::OutputEncoding = [Text.Encoding]::UTF8\n";
      const encoded = encodeCommand(prelude + script);
      let tmpFile: string | null = null;
      const args = ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass'];
      if (encoded.length <= MAX_ENCODED_COMMAND) {
        args.push('-EncodedCommand', encoded);
      } else {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-host-'));
        tmpFile = path.join(dir, `${randomBytes(8).toString('hex')}.ps1`);
        // UTF-8 with BOM so Windows PowerShell 5.1 reads non-ASCII literals correctly.
        fs.writeFileSync(tmpFile, `\ufeff${prelude}${script}`, { encoding: 'utf8', mode: 0o600 });
        args.push('-File', tmpFile);
      }
      const cleanup = () => {
        if (tmpFile) fs.rmSync(path.dirname(tmpFile), { recursive: true, force: true });
      };
      const child = spawn(exe, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      let stdout = '';
      let stderr = '';
      const timer = setTimeout(() => child.kill(), opts.timeoutMs ?? 10 * 60_000);
      child.stdout.setEncoding('utf8').on('data', (d: string) => {
        stdout += d;
      });
      child.stderr.setEncoding('utf8').on('data', (d: string) => {
        stderr += d;
      });
      child.on('error', (e) => {
        clearTimeout(timer);
        cleanup();
        reject(e);
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        cleanup();
        resolve({ code: code ?? -1, stdout, stderr });
      });
    });
}

/** ConvertTo-Json emits a bare object for one item and an array for many: normalise to an array. */
export function jsonArray<T>(text: string): T[] {
  const t = text.trim();
  if (!t) return [];
  const v = JSON.parse(t) as T | T[];
  return Array.isArray(v) ? v : [v];
}
