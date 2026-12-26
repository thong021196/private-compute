import { type DownloadOptions, defaultDownloadOptions } from './downloads';

/** Gateway configuration from environment variables (documented in .env.example). */
export interface GatewayConfig {
  host: string;
  port: number;
  /** Interval announced to host agents in `welcome`. */
  heartbeatSec: number;
  flushIntervalMs: number;
  sweepIntervalMs: number;
  offlineAfterMs: number;
  /** Jobs `running` without any update for this long are re-queued (host agents send a progress keepalive every 60 s). */
  staleJobMs: number;
  pollIntervalMs: number;
  /** Housekeeping interval: scheduled machine deletions + expired auth rows. */
  maintenanceIntervalMs: number;
  /** Outbox → SMTP delivery interval (only when SMTP_URL is set). */
  mailIntervalMs: number;
  actionTimeoutMs: number;
  handshakeTimeoutMs: number;
  pingIntervalMs: number;
  maxJobsPerClaim: number;
  /** AES-256 key for desktop tokens (null → desktop tunnel disabled). */
  desktopTokenKey: Buffer | null;
  /** One or more guacd servers; every new screen goes to the one carrying the fewest. */
  guacd: { host: string; port: number }[];
  /** Address guacd uses to reach this gateway (null → worked out from the guacd connection). */
  relayHost: string | null;
  /** Folder on the guacd machine for file transfer (one private subfolder per session). */
  guacdDriveDir: string;
  /** How often open desktops are checked against the database, besides the instant notices. */
  desktopRecheckMs: number;
  /** Storage for file backups of added computers, an rclone path (null → off), and the local server in front of it. */
  computerBackups: { remote: string; storeUrl: string } | null;
  /** This gateway's address for the other gateways, e.g. http://10.0.0.2:4000 (null: it is the only one). */
  nodeUrl: string | null;
  trustProxy: boolean;
  logLevel: string;
  /** Max MCP requests per agent per minute. */
  mcpRateLimitPerMin: number;
  /** Max registrations per IP per minute. */
  registerRateLimitPerMin: number;
  /** Failed host/agent token checks per IP per minute before further attempts get 429. */
  authFailuresPerMin: number;
  version: string;
  downloads: DownloadOptions;
}

const num = (v: string | undefined, def: number, min = 0): number => {
  if (v === undefined || v === '') return def;
  const n = Number(v);
  if (!Number.isFinite(n) || n < min) throw new Error(`invalid numeric setting: ${v}`);
  return n;
};

export function parseDesktopKey(hex: string | undefined): Buffer | null {
  if (!hex) return null;
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) throw new Error('DESKTOP_TOKEN_KEY must be 64 hex characters (32 bytes)');
  return Buffer.from(hex, 'hex');
}

export function loadConfig(
  env: NodeJS.ProcessEnv = process.env,
  overrides: Partial<GatewayConfig> = {},
): GatewayConfig {
  return {
    host: env.GATEWAY_HOST ?? '0.0.0.0',
    port: num(env.GATEWAY_PORT, 4000),
    heartbeatSec: num(env.GATEWAY_HEARTBEAT_SEC, 5, 1),
    flushIntervalMs: num(env.GATEWAY_FLUSH_MS, 2000, 50),
    sweepIntervalMs: num(env.GATEWAY_SWEEP_MS, 30_000, 100),
    offlineAfterMs: num(env.GATEWAY_OFFLINE_AFTER_MS, 120_000, 1000),
    staleJobMs: num(env.GATEWAY_STALE_JOB_MS, 15 * 60_000, 60_000),
    pollIntervalMs: num(env.GATEWAY_JOB_POLL_MS, 2000, 50),
    maintenanceIntervalMs: num(env.GATEWAY_MAINTENANCE_MS, 10 * 60_000, 1000),
    mailIntervalMs: num(env.GATEWAY_MAIL_MS, 15_000, 100),
    actionTimeoutMs: num(env.GATEWAY_ACTION_TIMEOUT_MS, 30_000, 100),
    handshakeTimeoutMs: num(env.GATEWAY_HANDSHAKE_TIMEOUT_MS, 10_000, 100),
    pingIntervalMs: num(env.GATEWAY_PING_MS, 30_000, 100),
    maxJobsPerClaim: num(env.GATEWAY_MAX_JOBS_PER_CLAIM, 10, 1),
    desktopTokenKey: parseDesktopKey(env.DESKTOP_TOKEN_KEY),
    guacd: (env.GUACD_HOST || '127.0.0.1')
      .split(',')
      .map((h) => h.trim())
      .filter(Boolean)
      .map((h) => {
        const m = /^([^:]+):(\d+)$/.exec(h);
        return { host: m?.[1] ?? h, port: m ? Number(m[2]) : num(env.GUACD_PORT, 4822, 1) };
      }),
    relayHost: env.DESKTOP_RELAY_HOST || null,
    guacdDriveDir: env.GUACD_DRIVE_DIR ?? '/tmp',
    desktopRecheckMs: num(env.GATEWAY_DESKTOP_RECHECK_MS, 60_000, 100),
    computerBackups: env.PC_BACKUP_REMOTE
      ? { remote: env.PC_BACKUP_REMOTE, storeUrl: env.PC_BACKUP_STORE_URL || 'http://127.0.0.1:4100' }
      : null,
    nodeUrl: env.GATEWAY_NODE_URL || null,
    trustProxy: env.GATEWAY_TRUST_PROXY === '1' || env.GATEWAY_TRUST_PROXY === 'true',
    logLevel: env.LOG_LEVEL ?? (env.NODE_ENV === 'test' ? 'silent' : 'info'),
    mcpRateLimitPerMin: num(env.GATEWAY_MCP_RATE_PER_MIN, 600, 1),
    registerRateLimitPerMin: num(env.GATEWAY_REGISTER_RATE_PER_MIN, 10, 1),
    authFailuresPerMin: num(env.GATEWAY_AUTH_FAILURES_PER_MIN, 120, 1),
    version: env.npm_package_version ?? '1.0.0',
    downloads: defaultDownloadOptions(env),
    ...overrides,
  };
}
