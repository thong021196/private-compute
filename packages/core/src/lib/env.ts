import { createHash } from 'node:crypto';
import { devKeysAllowed } from './secret-box';

/** Runtime configuration (documented in .env.example). Read lazily so tests can override process.env. */
export const env = {
  get isProduction(): boolean {
    return process.env.NODE_ENV === 'production';
  },
  get appUrl(): string {
    return (process.env.APP_URL ?? 'http://localhost:3000').replace(/\/+$/, '');
  },
  get gatewayUrl(): string {
    return (process.env.GATEWAY_URL ?? 'http://localhost:4000').replace(/\/+$/, '');
  },
  get gatewayPublicWs(): string {
    return (process.env.GATEWAY_PUBLIC_WS ?? 'ws://localhost:4000').replace(/\/+$/, '');
  },
  get rpId(): string {
    return process.env.RP_ID ?? 'localhost';
  },
  get rpName(): string {
    return process.env.RP_NAME ?? 'compute.kong.ltd';
  },
  /**
   * Who may create an account and a company (SIGNUP_ALLOWED): addresses and `@domain`s, comma-separated.
   * Empty = anyone. People a company invited always get in.
   */
  maySignUp(email: string): boolean {
    const allowed = (process.env.SIGNUP_ALLOWED ?? '')
      .split(',')
      .map((x) => x.trim().toLowerCase())
      .filter(Boolean);
    return allowed.length === 0 || allowed.some((a) => (a.startsWith('@') ? email.endsWith(a) : email === a));
  },
  /** Whether files of added computers are backed up: the installation has storage for them. */
  get computerBackups(): boolean {
    return !!process.env.PC_BACKUP_REMOTE;
  },
  /** Backup storage one added computer may use (PC_BACKUP_QUOTA_GB, default 50). */
  get computerBackupQuotaBytes(): number {
    return Number(process.env.PC_BACKUP_QUOTA_GB || 50) * 1e9;
  },
  get mailFrom(): string {
    return process.env.MAIL_FROM ?? 'compute.kong.ltd <no-reply@privatecompute.example>';
  },
};

let warnedDevKey = false;

/**
 * 32-byte AES-256 key for desktop tokens (DESKTOP_TOKEN_KEY, 64 hex chars).
 * Outside production a deterministic development key is derived so web + gateway agree without setup.
 */
export function desktopTokenKey(): Buffer {
  const hex = process.env.DESKTOP_TOKEN_KEY;
  if (hex && /^[0-9a-fA-F]{64}$/.test(hex)) return Buffer.from(hex, 'hex');
  if (!devKeysAllowed()) throw new Error('DESKTOP_TOKEN_KEY must be set to 64 hex characters in production');
  if (!warnedDevKey && hex) {
    warnedDevKey = true;
    console.warn('[pc/core] DESKTOP_TOKEN_KEY is not 64 hex chars; using the development key');
  }
  return createHash('sha256').update('private-compute-dev-desktop-token-key').digest();
}
