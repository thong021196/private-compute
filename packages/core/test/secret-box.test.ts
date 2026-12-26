import { sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { assertSecurityConfig, auth, desktopTokenKey, reencryptSecrets } from '../src/index';
import {
  assertDataKeyConfigured,
  dataKeyring,
  decryptSecret,
  encryptSecret,
  isEncrypted,
  keyIdOf,
  openSecret,
  SECRET_CONTEXT,
  SecretDecryptError,
} from '../src/lib/secret-box';
import { one } from '../src/lib/sql';
import { createSession, createTestDb, createUser, type TestDb, totpCode } from '../src/testing';

const KEY_A = 'a'.repeat(64);
const KEY_B = '0123456789abcdef'.repeat(4);
const ENV_KEYS = [
  'DATA_ENC_KEY',
  'DATA_ENC_KEY_ID',
  'DATA_ENC_PREVIOUS_KEYS',
  'NODE_ENV',
  'DESKTOP_TOKEN_KEY',
] as const;
const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
function restoreEnv() {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
}

let t: TestDb;
beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => {
  restoreEnv();
  await t?.drop();
});
afterEach(restoreEnv);

describe('secret box (AES-256-GCM envelope)', () => {
  it('round-trips with a key-id prefix and random IVs', () => {
    process.env.DATA_ENC_KEY = KEY_A;
    const a = encryptSecret('JBSWY3DPEHPK3PXP', 'totp:usr_1');
    const b = encryptSecret('JBSWY3DPEHPK3PXP', 'totp:usr_1');
    expect(a).toMatch(/^v1:[A-Za-z0-9_-]+$/);
    expect(a).not.toBe(b);
    expect(a).not.toContain('JBSWY3DPEHPK3PXP');
    expect(isEncrypted(a)).toBe(true);
    expect(isEncrypted('JBSWY3DPEHPK3PXP')).toBe(false);
    expect(decryptSecret(a, 'totp:usr_1')).toBe('JBSWY3DPEHPK3PXP');
    expect(decryptSecret(encryptSecret('Mật khẩu ✓', 'x'), 'x')).toBe('Mật khẩu ✓');
  });

  it('binds ciphertext to its context (copied onto another row fails)', () => {
    const v = encryptSecret('s3cr3t', SECRET_CONTEXT.totp('usr_a'));
    expect(() => decryptSecret(v, SECRET_CONTEXT.totp('usr_b'))).toThrow(SecretDecryptError);
  });

  it('detects tampering and malformed values without leaking material', () => {
    const v = encryptSecret('top secret value', 'ctx');
    const body = v.slice(3);
    const flipped = `v1:${body.slice(0, -2)}${body.at(-2) === 'A' ? 'B' : 'A'}${body.at(-1)}`;
    let err: unknown;
    try {
      decryptSecret(flipped, 'ctx');
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(SecretDecryptError);
    expect(String((err as Error).message)).not.toContain('top secret');
    expect(String((err as Error).message)).not.toContain(body.slice(0, 20));
    expect(() => decryptSecret('v1:short', 'ctx')).toThrow(SecretDecryptError);
    expect(() => decryptSecret('plaintext', 'ctx')).toThrow(/format/);
  });

  it('rotates keys: old ids stay readable via DATA_ENC_PREVIOUS_KEYS and openSecret re-wraps them', () => {
    process.env.DATA_ENC_KEY = KEY_A;
    const old = encryptSecret('seed', 'c');
    process.env.DATA_ENC_KEY = KEY_B;
    process.env.DATA_ENC_KEY_ID = 'v2';
    expect(() => decryptSecret(old, 'c')).toThrow(/unknown_key/);
    process.env.DATA_ENC_PREVIOUS_KEYS = `v1:${KEY_A}`;
    expect(decryptSecret(old, 'c')).toBe('seed');
    const { plaintext, rewrap } = openSecret(old, 'c');
    expect(plaintext).toBe('seed');
    expect(rewrap && keyIdOf(rewrap)).toBe('v2');
    expect(openSecret(rewrap as string, 'c').rewrap).toBeNull();
    // Legacy plaintext is returned as-is and wrapped with the current key.
    const legacy = openSecret('JBSWY3DPEHPK3PXP', 'c');
    expect(legacy.plaintext).toBe('JBSWY3DPEHPK3PXP');
    expect(legacy.rewrap?.startsWith('v2:')).toBe(true);
  });

  it('validates configuration: production requires DATA_ENC_KEY; malformed keys always fail', () => {
    process.env.NODE_ENV = 'production';
    process.env.APP_URL = 'https://app.privatecompute.example';
    delete process.env.DATA_ENC_KEY;
    expect(() => dataKeyring()).toThrow(/DATA_ENC_KEY must be set in production/);
    expect(() => desktopTokenKey()).toThrow(/DESKTOP_TOKEN_KEY/);
    // A production build served on loopback (local smoke / load tests) may use the development keys, loudly.
    process.env.APP_URL = 'http://127.0.0.1:3100';
    expect(assertSecurityConfig()).toEqual({ dataKeyId: 'v1', devKeys: ['DATA_ENC_KEY', 'DESKTOP_TOKEN_KEY'] });
    process.env.APP_URL = 'https://app.privatecompute.example';
    expect(() => assertSecurityConfig()).toThrow(/DATA_ENC_KEY/);
    process.env.DATA_ENC_KEY = KEY_A;
    delete process.env.DESKTOP_TOKEN_KEY;
    expect(() => assertSecurityConfig()).toThrow(/DESKTOP_TOKEN_KEY/);
    process.env.DESKTOP_TOKEN_KEY = KEY_B;
    expect(assertSecurityConfig()).toEqual({ dataKeyId: 'v1', devKeys: [] });
    process.env.NODE_ENV = 'test';
    process.env.DATA_ENC_KEY = 'not-hex';
    expect(() => dataKeyring()).toThrow(/64 hex/);
    process.env.DATA_ENC_KEY = KEY_A;
    process.env.DATA_ENC_KEY_ID = 'version1';
    expect(() => dataKeyring()).toThrow(/DATA_ENC_KEY_ID/);
    process.env.DATA_ENC_KEY_ID = 'v1';
    process.env.DATA_ENC_PREVIOUS_KEYS = 'v1:abc';
    expect(() => dataKeyring()).toThrow(/DATA_ENC_PREVIOUS_KEYS/);
    delete process.env.DATA_ENC_PREVIOUS_KEYS;
    delete process.env.DATA_ENC_KEY;
    expect(assertDataKeyConfigured()).toMatchObject({ keyId: 'v1', devKey: true });
  });
});

describe('development-key fallback', () => {
  it('keeps dev-encrypted rows readable after DATA_ENC_KEY is set locally, never in real production', () => {
    delete process.env.DATA_ENC_KEY;
    const devValue = encryptSecret('seed-from-dev', 'ctx');
    process.env.DATA_ENC_KEY = KEY_A;
    expect(decryptSecret(devValue, 'ctx')).toBe('seed-from-dev');
    const { rewrap } = openSecret(devValue, 'ctx');
    expect(rewrap).not.toBeNull();
    expect(decryptSecret(rewrap as string, 'ctx')).toBe('seed-from-dev');
    process.env.NODE_ENV = 'production';
    process.env.APP_URL = 'https://app.privatecompute.example';
    expect(() => decryptSecret(devValue, 'ctx')).toThrow(SecretDecryptError);
  });
});

describe('TOTP seeds are encrypted at rest', () => {
  it('stores new seeds encrypted and verifies codes through them', async () => {
    const u = await createUser(t.db, { name: 'Enc User' });
    const sid = await createSession(t.db, u.userId, { mfaPassed: false });
    const { secret } = await auth.beginTotpSetup(t.db, u.userId);
    const row = await one<{ secret: string }>(t.db, sql`select secret from totp_secrets where user_id = ${u.userId}`);
    expect(row?.secret).toMatch(/^v1:/);
    expect(row?.secret).not.toContain(secret);
    await auth.confirmTotp(t.db, sid, await totpCode(secret));
    const sid2 = await createSession(t.db, u.userId, { mfaPassed: false });
    await expect(auth.verifyTotp(t.db, sid2, await totpCode(secret, 1))).resolves.toEqual({ ok: true });
    // A database encrypted under another key fails loudly (INTERNAL, reason secret_key_mismatch), not silently.
    process.env.NODE_ENV = 'production';
    process.env.APP_URL = 'https://app.privatecompute.example';
    process.env.DATA_ENC_KEY = KEY_B;
    const sid3 = await createSession(t.db, u.userId, { mfaPassed: false });
    await expect(auth.verifyTotp(t.db, sid3, '123456')).rejects.toMatchObject({
      code: 'INTERNAL',
      details: { reason: 'secret_key_mismatch' },
    });
  });

  it('re-encrypts a legacy plaintext seed lazily on first use', async () => {
    const u = await createUser(t.db, { name: 'Legacy User' });
    const secret = 'PCDEMOMINHANTOTPSECRETKEYABCDEFG';
    await t.db.execute(
      sql`insert into totp_secrets (user_id, secret, confirmed_at) values (${u.userId}, ${secret}, now())`,
    );
    const sid = await createSession(t.db, u.userId, { mfaPassed: false });
    await expect(auth.verifyTotp(t.db, sid, await totpCode(secret))).resolves.toEqual({ ok: true });
    const row = await one<{ secret: string }>(t.db, sql`select secret from totp_secrets where user_id = ${u.userId}`);
    expect(row?.secret).toMatch(/^v1:/);
    expect(decryptSecret(row?.secret ?? '', SECRET_CONTEXT.totp(u.userId))).toBe(secret);
  });

  it('reencryptSecrets migrates plaintext rows and rows under previous keys (idempotent)', async () => {
    // Rows from earlier tests use the dev key, which is not configured below.
    await t.db.execute(sql`delete from totp_secrets`);
    const a = await createUser(t.db, { name: 'Plain A' });
    const b = await createUser(t.db, { name: 'Old key B' });
    await t.db.execute(
      sql`insert into totp_secrets (user_id, secret, confirmed_at) values (${a.userId}, 'JBSWY3DPEHPK3PXP', now())`,
    );
    process.env.DATA_ENC_KEY = KEY_A;
    process.env.DATA_ENC_KEY_ID = 'v7';
    const oldValue = encryptSecret('KRSXG5CTMVRXEZLU', SECRET_CONTEXT.totp(b.userId));
    await t.db.execute(
      sql`insert into totp_secrets (user_id, secret, confirmed_at) values (${b.userId}, ${oldValue}, now())`,
    );
    process.env.DATA_ENC_KEY = KEY_B;
    process.env.DATA_ENC_KEY_ID = 'v8';
    process.env.DATA_ENC_PREVIOUS_KEYS = `v7:${KEY_A}`;
    const report = await reencryptSecrets(t.db);
    expect(report).toEqual({ totp: 2, ssoClientSecrets: 0, backupPasswords: 0, guestPasswords: 0, failed: 0 });
    for (const [u, plain] of [
      [a.userId, 'JBSWY3DPEHPK3PXP'],
      [b.userId, 'KRSXG5CTMVRXEZLU'],
    ] as const) {
      const r = await one<{ secret: string }>(t.db, sql`select secret from totp_secrets where user_id = ${u}`);
      expect(r?.secret.startsWith('v8:')).toBe(true);
      expect(decryptSecret(r?.secret ?? '', SECRET_CONTEXT.totp(u))).toBe(plain);
    }
    expect((await reencryptSecrets(t.db)).totp).toBe(0);
    // An undecryptable row is reported, left untouched, and does not stop the run.
    const c = await createUser(t.db, { name: 'Lost key C' });
    process.env.DATA_ENC_KEY_ID = 'v9';
    process.env.DATA_ENC_KEY = KEY_A;
    const lost = encryptSecret('X', SECRET_CONTEXT.totp(c.userId));
    process.env.DATA_ENC_KEY_ID = 'v8';
    process.env.DATA_ENC_KEY = KEY_B;
    await t.db.execute(sql`insert into totp_secrets (user_id, secret) values (${c.userId}, ${lost})`);
    expect(await reencryptSecrets(t.db)).toMatchObject({ totp: 0, failed: 1 });
  });
});
