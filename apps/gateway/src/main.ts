/**
 * Gateway entry point: `node dist/main.js` (env: DATABASE_URL, GATEWAY_PORT, DESKTOP_TOKEN_KEY, DATA_ENC_KEY,
 * GUACD_HOST, GUACD_PORT, SMTP_URL, LOG_LEVEL …). Shuts down gracefully on SIGTERM/SIGINT.
 */
import {
  agents,
  assertSecurityConfig,
  audit,
  auth,
  computerBackups,
  createDb,
  createSmtpTransport,
  deliverOutbox,
  desktopTokenKey,
  env,
  hosts,
  machines,
  runScheduledBackups,
} from '@pc/core';
import { loadConfig } from './config';
import { createCoreAdapter, type MailTransport } from './core-adapter';
import { createGateway } from './server';

async function main() {
  // Refuses to start in production without DATA_ENC_KEY / DESKTOP_TOKEN_KEY (or with malformed keys / SMTP_URL).
  const security = assertSecurityConfig();
  const config = loadConfig();
  if (!config.desktopTokenKey) {
    // Outside production core derives a deterministic development key so web and gateway agree.
    config.desktopTokenKey = desktopTokenKey();
  }
  const db = createDb(process.env.DATABASE_URL, Number(process.env.GATEWAY_DB_POOL ?? 20));
  const core = createCoreAdapter(
    db,
    {
      auth,
      hosts,
      machines,
      agents,
      audit,
      deliverOutbox,
      runScheduledBackups: (d) => runScheduledBackups(d),
      computerBackups: env.computerBackups ? computerBackups(db) : undefined,
    },
    { ownsDb: true },
  );
  const smtp = process.env.SMTP_URL ? await createSmtpTransport() : null;
  const gw = await createGateway({ core, config, mailTransport: smtp as MailTransport | null });
  if (security.devKeys.length) {
    gw.app.log.warn({ devKeys: security.devKeys }, 'development keys in use (set them before going to production)');
  }
  let stopping = false;
  const shutdown = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    gw.app.log.info({ signal }, 'shutdown requested');
    const force = setTimeout(() => process.exit(1), 15_000);
    force.unref();
    try {
      await gw.close();
      smtp?.close();
      await core.close();
      process.exit(0);
    } catch (e) {
      gw.app.log.error({ error: (e as Error).message }, 'shutdown failed');
      process.exit(1);
    }
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('unhandledRejection', (e) => gw.app.log.error({ error: String(e) }, 'unhandled rejection'));
  await gw.listen();
}

main().catch((e) => {
  process.stderr.write(
    `${JSON.stringify({ level: 'fatal', msg: 'gateway failed to start', error: (e as Error).message })}\n`,
  );
  process.exit(1);
});
