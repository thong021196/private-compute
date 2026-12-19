import { isIPv4, isIPv6 } from 'node:net';

/**
 * IPv4 / IPv6 address and CIDR helpers for network policies (`session.officeCidrs`).
 * IPv4-mapped IPv6 addresses (`::ffff:203.0.113.7`) are treated as IPv4; zone ids (`fe80::1%eth0`) are ignored.
 */
export interface IpAddr {
  v: 4 | 6;
  n: bigint;
}
export interface Cidr extends IpAddr {
  prefix: number;
}

function v4ToBig(s: string): bigint {
  return s.split('.').reduce((acc, part) => (acc << 8n) | BigInt(Number(part)), 0n);
}

function v6ToBig(input: string): bigint | null {
  let s = input;
  // Embedded dotted quad (::ffff:1.2.3.4, 64:ff9b::1.2.3.4) → two hex groups.
  const lastColon = s.lastIndexOf(':');
  const tail = s.slice(lastColon + 1);
  if (tail.includes('.')) {
    if (!isIPv4(tail)) return null;
    const b = v4ToBig(tail);
    s = `${s.slice(0, lastColon + 1)}${((b >> 16n) & 0xffffn).toString(16)}:${(b & 0xffffn).toString(16)}`;
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const groups = (h: string | undefined): number[] | null => {
    if (!h) return [];
    const out: number[] = [];
    for (const g of h.split(':')) {
      if (!/^[0-9a-fA-F]{1,4}$/.test(g)) return null;
      out.push(Number.parseInt(g, 16));
    }
    return out;
  };
  const head = groups(halves[0]);
  const rest = groups(halves[1]);
  if (!head || !rest) return null;
  let all: number[];
  if (halves.length === 2) {
    const fill = 8 - head.length - rest.length;
    if (fill < 1) return null;
    all = [...head, ...new Array<number>(fill).fill(0), ...rest];
  } else {
    all = head;
  }
  if (all.length !== 8) return null;
  return all.reduce((acc, g) => (acc << 16n) | BigInt(g), 0n);
}

/** Parses an IP address (v4, v6, v4-mapped v6). Returns null when invalid. */
export function parseIp(input: string | null | undefined): IpAddr | null {
  if (typeof input !== 'string') return null;
  let s = input.trim();
  if (s.startsWith('[') && s.endsWith(']')) s = s.slice(1, -1);
  const zone = s.indexOf('%');
  if (zone >= 0) s = s.slice(0, zone);
  if (isIPv4(s)) return { v: 4, n: v4ToBig(s) };
  if (!isIPv6(s)) return null;
  const n = v6ToBig(s);
  if (n === null) return null;
  if (n >> 32n === 0xffffn) return { v: 4, n: n & 0xffffffffn };
  return { v: 6, n };
}

const bits = (v: 4 | 6) => (v === 4 ? 32 : 128);
const mask = (v: 4 | 6, prefix: number) => {
  const b = BigInt(bits(v));
  return prefix === 0 ? 0n : ((1n << b) - 1n) ^ ((1n << (b - BigInt(prefix))) - 1n);
};

/** Parses `addr/prefix` (or a bare address = single host). Host bits are cleared. Null when invalid. */
export function parseCidr(input: string | null | undefined): Cidr | null {
  if (typeof input !== 'string' || input.length > 64) return null;
  const s = input.trim();
  const slash = s.indexOf('/');
  const addrPart = slash >= 0 ? s.slice(0, slash) : s;
  if (addrPart.includes('%')) return null;
  const rawIsV6 = addrPart.includes(':');
  const ip = parseIp(addrPart);
  if (!ip) return null;
  // A v4-mapped v6 network is expressed in v4 terms (prefix - 96).
  const mappedV4 = rawIsV6 && ip.v === 4;
  let prefix = bits(ip.v);
  if (slash >= 0) {
    const p = s.slice(slash + 1);
    if (!/^\d{1,3}$/.test(p)) return null;
    prefix = Number(p);
    if (mappedV4) {
      if (prefix < 96 || prefix > 128) return null;
      prefix -= 96;
    }
    if (prefix > bits(ip.v)) return null;
  }
  return { v: ip.v, n: ip.n & mask(ip.v, prefix), prefix };
}

function formatV4(n: bigint): string {
  return [24n, 16n, 8n, 0n].map((sh) => String(Number((n >> sh) & 0xffn))).join('.');
}

function formatV6(n: bigint): string {
  const g: number[] = [];
  for (let i = 7; i >= 0; i--) g.push(Number((n >> BigInt(i * 16)) & 0xffffn));
  // Longest run of zero groups (length ≥ 2) becomes "::" (RFC 5952).
  let bestStart = -1;
  let bestLen = 0;
  for (let i = 0; i < 8; ) {
    if (g[i] !== 0) {
      i++;
      continue;
    }
    let j = i;
    while (j < 8 && g[j] === 0) j++;
    if (j - i > bestLen && j - i >= 2) {
      bestStart = i;
      bestLen = j - i;
    }
    i = j;
  }
  const hex = g.map((x) => x.toString(16));
  if (bestStart < 0) return hex.join(':');
  return `${hex.slice(0, bestStart).join(':')}::${hex.slice(bestStart + bestLen).join(':')}`;
}

export function formatCidr(c: Cidr): string {
  return `${c.v === 4 ? formatV4(c.n) : formatV6(c.n)}/${c.prefix}`;
}

/** Canonical form (`10.0.0.0/24`, `2001:db8::/32`) or null when invalid. */
export function normalizeCidr(input: string): string | null {
  const c = parseCidr(input);
  return c ? formatCidr(c) : null;
}

export function cidrContains(c: Cidr, ip: IpAddr): boolean {
  return c.v === ip.v && (ip.n & mask(c.v, c.prefix)) === c.n;
}

/** True when `ip` is inside any of `cidrs` (invalid entries are ignored; a missing/invalid ip never matches). */
export function ipInCidrs(ip: string | null | undefined, cidrs: readonly string[]): boolean {
  const addr = parseIp(ip);
  if (!addr) return false;
  for (const s of cidrs) {
    const c = parseCidr(s);
    if (c && cidrContains(c, addr)) return true;
  }
  return false;
}

/** Loopback, private, link-local, CGNAT, ULA, multicast, unspecified, documentation — anything not publicly routable. */
export function isPrivateIp(ip: string): boolean {
  const a = parseIp(ip);
  if (!a) return true;
  const ranges4 = [
    '0.0.0.0/8',
    '10.0.0.0/8',
    '100.64.0.0/10',
    '127.0.0.0/8',
    '169.254.0.0/16',
    '172.16.0.0/12',
    '192.0.0.0/24',
    '192.0.2.0/24',
    '192.168.0.0/16',
    '198.18.0.0/15',
    '198.51.100.0/24',
    '203.0.113.0/24',
    '224.0.0.0/4',
    '240.0.0.0/4',
  ];
  const ranges6 = ['::/128', '::1/128', 'fc00::/7', 'fe80::/10', 'ff00::/8', '2001:db8::/32', '64:ff9b::/96'];
  return ipInCidrs(ip, a.v === 4 ? ranges4 : ranges6);
}
