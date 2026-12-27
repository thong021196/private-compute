import os from 'node:os';
import { AGENT_VERSION } from '@pc/protocol';
import type { Driver } from './drivers/types';
import { httpRequest } from './http';

export const CODE_PATTERN = /^PCR-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/;

export function normalizeCode(code: string): string {
  const c = code.trim().toUpperCase().replace(/\s+/g, '');
  if (!CODE_PATTERN.test(c)) throw new Error('The registration code looks wrong. It has the form PCR-XXXX-XXXX-XXXX.');
  return c;
}

export function normalizeServer(server: string): string {
  let u: URL;
  try {
    u = new URL(server);
  } catch {
    throw new Error(`"${server}" is not a valid server URL (example: https://gateway.example.com)`);
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error('The server URL must start with https://');
  return u.toString().replace(/\/+$/, '');
}

export interface RegisterResult {
  hostId: string;
  token: string;
  orgId?: string;
}

/** Calls POST /v1/hosts/register on the gateway with the host's capacity. */
export async function registerHost(opts: {
  server: string;
  code: string;
  name: string;
  driver: Driver;
  ca?: string;
}): Promise<RegisterResult> {
  const [capacity, hvOs] = await Promise.all([opts.driver.capacity(), opts.driver.describeOs()]);
  const body = JSON.stringify({
    code: normalizeCode(opts.code),
    name: opts.name,
    platform: opts.driver.platform,
    os: hvOs,
    cpuCores: capacity.cpuCores,
    ramMb: capacity.ramMb,
    diskGb: capacity.diskGb,
    agentVersion: AGENT_VERSION,
  });
  const res = await httpRequest(`${normalizeServer(opts.server)}/v1/hosts/register`, {
    method: 'POST',
    body,
    headers: { 'content-type': 'application/json', 'user-agent': `pc-host/${AGENT_VERSION} (${os.platform()})` },
    ca: opts.ca,
    timeoutMs: 30_000,
  });
  let json: { hostId?: string; token?: string; orgId?: string; error?: { code?: string; message?: string } } = {};
  try {
    json = JSON.parse(res.body);
  } catch {
    /* ignore */
  }
  if (res.status === 200 || res.status === 201) {
    if (!json.hostId || !json.token) throw new Error('The gateway answered without a host id or token');
    return { hostId: json.hostId, token: json.token, orgId: json.orgId };
  }
  const code = json.error?.code;
  if (
    code === 'NOT_FOUND' ||
    code === 'VALIDATION' ||
    code === 'UNAUTHENTICATED' ||
    [400, 401, 404].includes(res.status)
  ) {
    throw new Error(
      opts.driver.platform === 'pc'
        ? 'The connection code is invalid, expired or already used. Get a new one in compute.kong.ltd › Add a computer.'
        : 'The registration code is invalid, expired or already used. Create a new code in Servers › Connect server.',
    );
  }
  if (res.status === 429) throw new Error('Too many attempts. Wait a minute and try again.');
  throw new Error(`Registration failed (HTTP ${res.status}${json.error?.message ? `: ${json.error.message}` : ''})`);
}
