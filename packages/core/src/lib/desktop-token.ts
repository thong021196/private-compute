import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { desktopTokenKey } from './env';

/**
 * Token format: base64( JSON{ iv: base64, value: base64(AES-256-CBC(JSON payload)) } ).
 * guacamole-lite decrypts with 'ascii' output, so non-ASCII characters are \u-escaped before encryption.
 */
export const DESKTOP_CIPHER = 'aes-256-cbc';

const asciiJson = (v: unknown): string =>
  JSON.stringify(v).replace(/[\u007f-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);

export function encryptDesktopToken(payload: unknown, key: Buffer = desktopTokenKey()): string {
  const iv = randomBytes(16);
  const cipher = createCipheriv(DESKTOP_CIPHER, key, iv);
  const value = Buffer.concat([cipher.update(asciiJson(payload), 'utf8'), cipher.final()]).toString('base64');
  return Buffer.from(JSON.stringify({ iv: iv.toString('base64'), value }), 'utf8').toString('base64');
}

export function decryptDesktopToken<T = unknown>(token: string, key: Buffer = desktopTokenKey()): T {
  const outer = JSON.parse(Buffer.from(token, 'base64').toString('utf8')) as { iv: string; value: string };
  const decipher = createDecipheriv(DESKTOP_CIPHER, key, Buffer.from(outer.iv, 'base64'));
  const plain = Buffer.concat([decipher.update(Buffer.from(outer.value, 'base64')), decipher.final()]).toString('utf8');
  return JSON.parse(plain) as T;
}

export interface DesktopTokenPayload {
  connection: { type: 'rdp'; settings: Record<string, string | number | boolean> };
  machineId: string;
  hostId: string | null;
  userId: string;
  orgId: string;
  mode: 'use' | 'view' | 'control';
  viewRequestId: string | null;
  /** Machine reference on its server; the server's agent connects to it (never an address chosen here). */
  machineRef: string;
  /** Web session (sha256 id) that opened the desktop: signing out closes it. */
  sid: string | null;
  /** Epoch ms after which an accepted view/control session must end; null = no limit. */
  until: number | null;
  /** A screen without input for this long is closed; null while only watching. */
  idleMinutes: number | null;
  /** True: this person watches the owner's live session and must never sign in on their own (consent views). */
  joinOnly: boolean;
  /** Ask for a user name and password even when the system has an account for this computer. */
  askSignIn: boolean;
  /** Expiry, epoch milliseconds. The gateway must reject tokens after this instant. */
  exp: number;
  jti: string;
}
