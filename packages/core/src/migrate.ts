/** CLI: `npm run migrate -w @pc/core` — applies migrations to $DATABASE_URL, then encrypts legacy secrets. */
import { createDb } from './db';
import { runMigrations } from './migrations';
import { reencryptSecrets } from './services/security';

const db = createDb(undefined, 3);
runMigrations(db)
  .then(async () => {
    console.log('migrations applied');
    const r = await reencryptSecrets(db);
    const n = r.totp + r.ssoClientSecrets + r.backupPasswords;
    if (n > 0 || r.failed > 0) {
      console.log(
        `secrets re-encrypted: ${n} (totp ${r.totp}, sso ${r.ssoClientSecrets}, backups ${r.backupPasswords}), failed ${r.failed}`,
      );
    }
    return db.$client.end();
  })
  .catch(async (e) => {
    console.error('migration failed:', e instanceof Error ? e.message : e);
    await db.$client.end().catch(() => {});
    process.exit(1);
  });
