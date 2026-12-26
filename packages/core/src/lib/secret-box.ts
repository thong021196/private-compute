import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';

/**
 * Encryption at rest for secrets that must be reversible (TOTP seeds, SSO client secrets, backup passwords).
 *
 * Envelope encryption with AES-256-GCM:
 *   - a fresh 256-bit data key (DEK) encrypts each value (AAD binds it to a caller-supplied context, e.g.
 *     `totp:<userId>`, so a ciphertext copied onto another row fails to decrypt);
 *   - the master key (KEK, `DATA_ENC_KEY`) wraps the DEK with AES-256-GCM.
 * Stored form: `<keyId>:<base64url(format | kekIv | kekTag | wrappedDek | iv | tag | ciphertext)>`, e.g. `v1:AQ…`.
 * The key id prefix makes rotation possible: set a new `DATA_ENC_KEY` + `DATA_ENC_KEY_ID` (v2), move the old key to
 * `DATA_ENC_PREVIOUS_KEYS=v1:<hex>`, then run `reencryptSecrets` (or let reads re-encrypt lazily).
 *
 * Configuration (read lazily, so tests can change process.env):
 *   DATA_ENC_KEY            64 hex chars (required in production; a deterministic, publicly known development key
 *                           is used — with a loud warning — elsewhere)
 *   DATA_ENC_KEY_ID         id of DATA_ENC_KEY, `v<digits>` (default v1)
 *   DATA_ENC_PREVIOUS_KEYS  comma-separated `v<n>:<64 hex>` keys kept for decryption only
 * Error messages never contain key material, plaintext or ciphertext.
 */

const FORMAT = 1;
const KEY_ID_RE = /^v[0-9]{1,4}$/;
const HEX64_RE = /^[0-9a-fA-F]{64}$/;
const ENC_RE = /^(v[0-9]{1,4}):([A-Za-z0-9_-]{40,})$/;
const IV = 12;
const TAG = 16;
const DEK = 32;
const HEADER = 1 + IV + TAG + DEK + IV + TAG;

export interface DataKeyring {
  currentId: string;
  current: Buffer;
  keys: Map<string, Buffer>;
  /** True when the built-in development key is in use (never in production). */
  devKey: boolean;
}

let cached: { sig: string; ring: DataKeyring } | null = null;
let warned = false;

/**
 * Development keys are allowed outside production, and in production only when APP_URL is a loopback address
 * (local smoke / load tests of a `next start` build). Any real deployment (public APP_URL) must configure keys.
 */
export function devKeysAllowed(): boolean {
  if (process.env.NODE_ENV !== 'production') return true;
  try {
    const host = new URL(process.env.APP_URL ?? 'http://localhost:3000').hostname;
    return host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host === '::1';
  } catch {
    return false;
  }
}

const DEV_KEY = createHash('sha256').update('private-compute-dev-data-encryption-key').digest();

function configError(msg: string): Error {
  return new Error(`[pc/core] ${msg}`);
}

/** Current keyring from the environment (memoised per configuration). Throws on invalid or missing-in-production keys. */
export function dataKeyring(): DataKeyring {
  const sig = [
    process.env.NODE_ENV ?? '',
    process.env.APP_URL ?? '',
    process.env.DATA_ENC_KEY ?? '',
    process.env.DATA_ENC_KEY_ID ?? '',
    process.env.DATA_ENC_PREVIOUS_KEYS ?? '',
  ].join('|');
  if (cached?.sig === sig) return cached.ring;

  const currentId = (process.env.DATA_ENC_KEY_ID ?? 'v1').trim() || 'v1';
  if (!KEY_ID_RE.test(currentId)) throw configError('DATA_ENC_KEY_ID must look like v1, v2, …');
  const hex = (process.env.DATA_ENC_KEY ?? '').trim();
  let current: Buffer;
  let devKey = false;
  if (hex) {
    if (!HEX64_RE.test(hex)) throw configError('DATA_ENC_KEY must be 64 hex characters (32 bytes)');
    current = Buffer.from(hex, 'hex');
  } else {
    if (!devKeysAllowed()) throw configError('DATA_ENC_KEY must be set in production (64 hex characters)');
    current = DEV_KEY;
    devKey = true;
    if (
      !warned &&
      (process.env.NODE_ENV === 'production' || (process.env.NODE_ENV !== 'test' && !process.env.VITEST))
    ) {
      warned = true;
      console.warn(
        '\n[pc/core] WARNING: DATA_ENC_KEY is not set — secrets at rest are encrypted with the PUBLIC development key.\n' +
          '[pc/core] Generate one with `openssl rand -hex 32` before storing real data. Production refuses to start without it.\n',
      );
    }
  }
  const keys = new Map<string, Buffer>([[currentId, current]]);
  for (const part of (process.env.DATA_ENC_PREVIOUS_KEYS ?? '').split(',')) {
    const item = part.trim();
    if (!item) continue;
    const i = item.indexOf(':');
    const id = item.slice(0, i);
    const k = item.slice(i + 1);
    if (i < 0 || !KEY_ID_RE.test(id) || !HEX64_RE.test(k)) {
      throw configError('DATA_ENC_PREVIOUS_KEYS must be a comma-separated list of v<n>:<64 hex>');
    }
    if (keys.has(id)) throw configError(`DATA_ENC_PREVIOUS_KEYS repeats key id ${id}`);
    keys.set(id, Buffer.from(k, 'hex'));
  }
  const ring = { currentId, current, keys, devKey };
  cached = { sig, ring };
  return ring;
}

/** Fails fast (at boot) when production is missing DATA_ENC_KEY or any key setting is malformed. */
export function assertDataKeyConfigured(): { keyId: string; devKey: boolean; previousKeyIds: string[] } {
  const r = dataKeyring();
  return { keyId: r.currentId, devKey: r.devKey, previousKeyIds: [...r.keys.keys()].filter((k) => k !== r.currentId) };
}

/** True for values produced by encryptSecret (any key id). */
export function isEncrypted(value: string | null | undefined): boolean {
  return typeof value === 'string' && ENC_RE.test(value);
}

/** Key id of an encrypted value, or null for legacy plaintext. */
export function keyIdOf(value: string): string | null {
  return ENC_RE.exec(value)?.[1] ?? null;
}

const aadData = (keyId: string, context: string) => Buffer.from(`pc:data:${keyId}:${context}`, 'utf8');
const aadKey = (keyId: string) => Buffer.from(`pc:dek:${keyId}`, 'utf8');

/** Encrypts `plaintext` with the current master key, bound to `context` (e.g. `totp:usr_…`). */
export function encryptSecret(plaintext: string, context: string): string {
  if (typeof plaintext !== 'string') throw new TypeError('encryptSecret expects a string');
  const ring = dataKeyring();
  const dek = randomBytes(DEK);
  const kekIv = randomBytes(IV);
  const kc = createCipheriv('aes-256-gcm', ring.current, kekIv);
  kc.setAAD(aadKey(ring.currentId));
  const wrapped = Buffer.concat([kc.update(dek), kc.final()]);
  const kekTag = kc.getAuthTag();
  const iv = randomBytes(IV);
  const dc = createCipheriv('aes-256-gcm', dek, iv);
  dc.setAAD(aadData(ring.currentId, context));
  const ct = Buffer.concat([dc.update(plaintext, 'utf8'), dc.final()]);
  const tag = dc.getAuthTag();
  dek.fill(0);
  const blob = Buffer.concat([Buffer.from([FORMAT]), kekIv, kekTag, wrapped, iv, tag, ct]);
  return `${ring.currentId}:${blob.toString('base64url')}`;
}

export class SecretDecryptError extends Error {
  constructor(public reason: 'format' | 'unknown_key' | 'auth') {
    super(`secret could not be decrypted (${reason})`);
    this.name = 'SecretDecryptError';
  }
}

function decryptWith(key: Buffer, keyId: string, blob: Buffer, context: string): string {
  let o = 1;
  const take = (n: number) => {
    const b = blob.subarray(o, o + n);
    o += n;
    return b;
  };
  const kekIv = take(IV);
  const kekTag = take(TAG);
  const wrapped = take(DEK);
  const iv = take(IV);
  const tag = take(TAG);
  const ct = blob.subarray(o);
  const kd = createDecipheriv('aes-256-gcm', key, kekIv);
  kd.setAAD(aadKey(keyId));
  kd.setAuthTag(kekTag);
  const dek = Buffer.concat([kd.update(wrapped), kd.final()]);
  const dd = createDecipheriv('aes-256-gcm', dek, iv);
  dd.setAAD(aadData(keyId, context));
  dd.setAuthTag(tag);
  const out = Buffer.concat([dd.update(ct), dd.final()]).toString('utf8');
  dek.fill(0);
  return out;
}

/**
 * Decrypts and reports whether the built-in development key had to be used. Outside real production (see
 * devKeysAllowed) values written with the development key stay readable after DATA_ENC_KEY is configured, so local
 * databases seeded before the key existed keep working (and are re-wrapped by openSecret).
 */
function decryptDetailed(value: string, context: string): { plaintext: string; devFallback: boolean } {
  const m = ENC_RE.exec(value ?? '');
  if (!m?.[1] || !m[2]) throw new SecretDecryptError('format');
  const keyId = m[1];
  const ring = dataKeyring();
  const key = ring.keys.get(keyId);
  const blob = Buffer.from(m[2], 'base64url');
  if (blob.length < HEADER || blob[0] !== FORMAT) throw new SecretDecryptError('format');
  if (key) {
    try {
      return { plaintext: decryptWith(key, keyId, blob, context), devFallback: false };
    } catch {
      // fall through to the development-key fallback below
    }
  }
  if (!ring.devKey && devKeysAllowed()) {
    try {
      return { plaintext: decryptWith(DEV_KEY, keyId, blob, context), devFallback: true };
    } catch {
      // not the development key either
    }
  }
  throw new SecretDecryptError(key ? 'auth' : 'unknown_key');
}

/** Decrypts a value from encryptSecret. Throws SecretDecryptError (no secret material in the message). */
export function decryptSecret(value: string, context: string): string {
  return decryptDetailed(value, context).plaintext;
}

/**
 * Reads a stored secret that may still be legacy plaintext or encrypted with a previous key.
 * `rewrap` is the value to store back (current key) when the stored form is outdated, else null.
 */
export function openSecret(stored: string, context: string): { plaintext: string; rewrap: string | null } {
  if (!isEncrypted(stored)) return { plaintext: stored, rewrap: encryptSecret(stored, context) };
  const { plaintext, devFallback } = decryptDetailed(stored, context);
  const outdated = devFallback || keyIdOf(stored) !== dataKeyring().currentId;
  return { plaintext, rewrap: outdated ? encryptSecret(plaintext, context) : null };
}

/** AAD contexts used by core (one place, so rotation code and services agree). */
export const SECRET_CONTEXT = {
  totp: (userId: string) => `totp:${userId}`,
  ssoClientSecret: (connectionId: string) => `sso_client_secret:${connectionId}`,
  guestPassword: (machineId: string) => `guest_password:${machineId}`,
  computerBackup: (machineId: string) => `computer_backup:${machineId}`,
  ssoCodeVerifier: (stateId: string) => `sso_pkce:${stateId}`,
} as const;
