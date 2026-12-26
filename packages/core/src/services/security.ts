import { sql } from 'drizzle-orm';
import type { Db } from '../db';
import {
  assertDataKeyConfigured,
  dataKeyring,
  devKeysAllowed,
  isEncrypted,
  openSecret,
  SECRET_CONTEXT,
} from '../lib/secret-box';
import { rows } from '../lib/sql';

/**
 * Boot-time security configuration check. Call once when a server process starts (web `instrumentation.ts`
 * register(), gateway main). Throws in production when DATA_ENC_KEY / DESKTOP_TOKEN_KEY are missing or malformed.
 */
export function assertSecurityConfig(): { dataKeyId: string; devKeys: string[] } {
  const data = assertDataKeyConfigured();
  const devKeys: string[] = data.devKey ? ['DATA_ENC_KEY'] : [];
  const desktop = process.env.DESKTOP_TOKEN_KEY;
  if (!desktop || !/^[0-9a-fA-F]{64}$/.test(desktop)) {
    if (!devKeysAllowed()) {
      throw new Error('[pc/core] DESKTOP_TOKEN_KEY must be set to 64 hex characters in production');
    }
    devKeys.push('DESKTOP_TOKEN_KEY');
  }
  if (process.env.NODE_ENV === 'production' && process.env.SMTP_URL && !/^smtps?:\/\//.test(process.env.SMTP_URL)) {
    throw new Error('[pc/core] SMTP_URL must start with smtp:// or smtps://');
  }
  return { dataKeyId: data.keyId, devKeys };
}

// ---------------------------------------------------------------------------------------------
// Re-encryption (legacy plaintext → encrypted; previous key ids → current key)
// ---------------------------------------------------------------------------------------------
export interface ReencryptReport {
  totp: number;
  ssoClientSecrets: number;
  backupPasswords: number;
  guestPasswords: number;
  /** Rows that could not be decrypted with any configured key (left untouched; investigate). */
  failed: number;
}

/**
 * Encrypts legacy plaintext TOTP seeds and re-wraps every secret that is not under the current key id.
 * Idempotent and safe to run repeatedly (also runs after `npm run migrate`). Rows are updated with a
 * compare-and-set on the old value, so concurrent lazy re-encryption on read never conflicts.
 */
export async function reencryptSecrets(db: Db, batch = 500): Promise<ReencryptReport> {
  const report: ReencryptReport = { totp: 0, ssoClientSecrets: 0, backupPasswords: 0, guestPasswords: 0, failed: 0 };
  const prefix = `${dataKeyring().currentId}:`;
  const rewrapOrNull = (stored: string, context: string): string | null => {
    try {
      return openSecret(stored, context).rewrap;
    } catch {
      report.failed++;
      return null;
    }
  };

  let after = '';
  for (;;) {
    const list = await rows<{ userId: string; secret: string }>(
      db,
      sql`select user_id as "userId", secret from totp_secrets
          where user_id > ${after} and left(secret, ${prefix.length}) <> ${prefix} order by user_id limit ${batch}`,
    );
    for (const r of list) {
      const rewrap = rewrapOrNull(r.secret, SECRET_CONTEXT.totp(r.userId));
      if (!rewrap) continue;
      await db.execute(
        sql`update totp_secrets set secret = ${rewrap} where user_id = ${r.userId} and secret = ${r.secret}`,
      );
      report.totp++;
    }
    const last = list[list.length - 1];
    if (!last || list.length < batch) break;
    after = last.userId;
  }

  const sso = await rows<{ id: string; enc: string }>(
    db,
    sql`select id, client_secret_enc as enc from sso_connections where left(client_secret_enc, ${prefix.length}) <> ${prefix}`,
  );
  for (const r of sso) {
    const rewrap = rewrapOrNull(r.enc, SECRET_CONTEXT.ssoClientSecret(r.id));
    if (!rewrap) continue;
    await db.execute(
      sql`update sso_connections set client_secret_enc = ${rewrap} where id = ${r.id} and client_secret_enc = ${r.enc}`,
    );
    report.ssoClientSecrets++;
  }

  const repositories = await rows<{ id: string; password: string }>(
    db,
    sql`select machine_id as id, password from computer_backups where left(password, ${prefix.length}) <> ${prefix}`,
  );
  for (const r of repositories) {
    const rewrap = rewrapOrNull(r.password, SECRET_CONTEXT.computerBackup(r.id));
    if (!rewrap) continue;
    await db.execute(
      sql`update computer_backups set password = ${rewrap} where machine_id = ${r.id} and password = ${r.password}`,
    );
    report.backupPasswords++;
  }

  const guests = await rows<{ id: string; password: string }>(
    db,
    sql`select id, guest_password as password from machines where left(guest_password, ${prefix.length}) <> ${prefix}`,
  );
  for (const r of guests) {
    const rewrap = rewrapOrNull(r.password, SECRET_CONTEXT.guestPassword(r.id));
    if (!rewrap) continue;
    await db.execute(
      sql`update machines set guest_password = ${rewrap} where id = ${r.id} and guest_password = ${r.password}`,
    );
    report.guestPasswords++;
  }

  return report;
}

/** True when a stored value is encrypted (helper for health checks / tests). */
export const storedSecretIsEncrypted = isEncrypted;
