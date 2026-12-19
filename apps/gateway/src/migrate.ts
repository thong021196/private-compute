/**
 * One-shot database migration for container deployments: `node dist/migrate.js`.
 * Uses core's runMigrations (advisory-locked, safe to run from several replicas). In the image the
 * drizzle folder sits next to dist/ (apps/gateway/drizzle), which is where the bundled core looks.
 * In the monorepo use `npm run db:migrate` instead.
 */
import { assertSecurityConfig, createDb, reencryptSecrets, runMigrations } from '@pc/core';

const db = createDb(process.env.DATABASE_URL, 2);
Promise.resolve()
  .then(() => assertSecurityConfig())
  .then(() => runMigrations(db))
  .then(async () => {
    process.stdout.write(`${JSON.stringify({ level: 'info', msg: 'migrations applied' })}\n`);
    // Same as `npm run migrate -w @pc/core`: (re-)encrypt secrets at rest with the current DATA_ENC_KEY.
    const r = await reencryptSecrets(db);
    process.stdout.write(`${JSON.stringify({ level: 'info', msg: 'secrets checked', ...r })}\n`);
    await db.$client.end();
  })
  .catch(async (e) => {
    process.stderr.write(
      `${JSON.stringify({ level: 'fatal', msg: 'migration failed', error: (e as Error).message })}\n`,
    );
    await db.$client.end().catch(() => undefined);
    process.exit(1);
  });
