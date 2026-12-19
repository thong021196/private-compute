import { sql } from 'drizzle-orm';
import type { Db } from '../db';
import {
  assertDataKeyConfigured,
  dataKeyring,
  devKeysAllowed,
  encryptSecret,
  isEncrypted,
  openSecret,
  SECRET_CONTEXT,
} from '../lib/secret-box';
import { one, rows } from '../lib/sql';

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
// Org secrets (reversible, encrypted at rest)
// ---------------------------------------------------------------------------------------------
export const ORG_SECRET = { s3SecretAccessKey: 'backup.s3.secretAccessKey' } as const;

export async function setOrgSecret(db: Db, orgId: string, name: string, value: string): Promise<void> {
  const enc = encryptSecret(value, SECRET_CONTEXT.orgSecret(orgId, name));
  await db.execute(
    sql`insert into org_secrets (org_id, name, value_enc, updated_at) values (${orgId}, ${name}, ${enc}, now())
        on conflict (org_id, name) do update set value_enc = excluded.value_enc, updated_at = now()`,
  );
}

export async function deleteOrgSecret(db: Db, orgId: string, name: string): Promise<void> {
  await db.execute(sql`delete from org_secrets where org_id = ${orgId} and name = ${name}`);
}

/** Decrypted org secret (for workers, e.g. offsite backup upload), or null. Never log the result. */
export async function getOrgSecret(db: Db, orgId: string, name: string): Promise<string | null> {
  const r = await one<{ valueEnc: string }>(
    db,
    sql`select value_enc as "valueEnc" from org_secrets where org_id = ${orgId} and name = ${name}`,
  );
  if (!r) return null;
  const { plaintext, rewrap } = openSecret(r.valueEnc, SECRET_CONTEXT.orgSecret(orgId, name));
  if (rewrap) {
    await db.execute(
      sql`update org_secrets set value_enc = ${rewrap} where org_id = ${orgId} and name = ${name} and value_enc = ${r.valueEnc}`,
    );
  }
  return plaintext;
}

// ---------------------------------------------------------------------------------------------
// Re-encryption (legacy plaintext → encrypted; previous key ids → current key)
// ---------------------------------------------------------------------------------------------
export interface ReencryptReport {
  totp: number;
  ssoClientSecrets: number;
  orgSecrets: number;
  /** Rows that could not be decrypted with any configured key (left untouched; investigate). */
  failed: number;
}

/**
 * Encrypts legacy plaintext TOTP seeds and re-wraps every secret that is not under the current key id.
 * Idempotent and safe to run repeatedly (also runs after `npm run migrate`). Rows are updated with a
 * compare-and-set on the old value, so concurrent lazy re-encryption on read never conflicts.
 */
export async function reencryptSecrets(db: Db, batch = 500): Promise<ReencryptReport> {
  const report: ReencryptReport = { totp: 0, ssoClientSecrets: 0, orgSecrets: 0, failed: 0 };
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

  const os = await rows<{ orgId: string; name: string; enc: string }>(
    db,
    sql`select org_id as "orgId", name, value_enc as enc from org_secrets where left(value_enc, ${prefix.length}) <> ${prefix}`,
  );
  for (const r of os) {
    const rewrap = rewrapOrNull(r.enc, SECRET_CONTEXT.orgSecret(r.orgId, r.name));
    if (!rewrap) continue;
    await db.execute(
      sql`update org_secrets set value_enc = ${rewrap} where org_id = ${r.orgId} and name = ${r.name} and value_enc = ${r.enc}`,
    );
    report.orgSecrets++;
  }
  return report;
}

/** True when a stored value is encrypted (helper for health checks / tests). */
export const storedSecretIsEncrypted = isEncrypted;
