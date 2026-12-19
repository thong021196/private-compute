import path from 'node:path';
import type { AgentScopes } from '../contracts';

/**
 * Pure scope logic for AI agents (used by agents.authorizeAction and testable without a DB).
 * Paths are resolved lexically on the core side; the host agent re-checks after resolving symlinks.
 */
export type NormalizedPath = { style: 'win' | 'posix'; norm: string; cmp: string };

const WIN_DRIVE = /^[a-zA-Z]:[\\/]/;

export function normalizeAgentPath(input: string): NormalizedPath | null {
  if (typeof input !== 'string') return null;
  const raw = input.normalize('NFC').trim();
  if (!raw || raw.length > 1024) return null;
  for (let i = 0; i < raw.length; i++) if (raw.charCodeAt(i) < 0x20) return null; // NUL and control characters

  if (WIN_DRIVE.test(raw) || raw.startsWith('\\\\')) {
    // Reject device / extended-length paths and UNC shares (never in scope).
    if (raw.startsWith('\\\\')) return null;
    const rest = raw.slice(2);
    // Alternate data streams ("file.txt:secret") and wildcard characters.
    if (/[:*?"<>|]/.test(rest)) return null;
    let norm = path.win32.normalize(raw.replace(/\//g, '\\'));
    // Windows ignores trailing dots/spaces on each segment ("Secret." == "Secret").
    norm = norm
      .split('\\')
      .map((seg, i) => (i === 0 ? seg : seg.replace(/[. ]+$/g, '')))
      .join('\\');
    if (norm.length > 3) norm = norm.replace(/\\+$/g, '');
    const segs = norm.split('\\');
    // 8.3 short names (KETOAN~1) can alias any directory: refuse them.
    if (segs.some((s, i) => i > 0 && /~\d/.test(s))) return null;
    if (segs.includes('..')) return null;
    const drive = (norm[0] ?? '').toUpperCase();
    norm = drive + norm.slice(1);
    return { style: 'win', norm, cmp: norm.toLowerCase() };
  }

  if (!raw.startsWith('/')) return null;
  let norm = path.posix.normalize(raw);
  if (norm.length > 1) norm = norm.replace(/\/+$/g, '');
  if (norm.split('/').includes('..')) return null;
  return { style: 'posix', norm, cmp: norm };
}

export function isInside(child: NormalizedPath, parent: NormalizedPath): boolean {
  if (child.style !== parent.style) return false;
  const sep = child.style === 'win' ? '\\' : '/';
  if (child.cmp === parent.cmp) return true;
  const base = parent.cmp.endsWith(sep) ? parent.cmp : parent.cmp + sep;
  return child.cmp.startsWith(base);
}

export function pathAllowed(
  p: string,
  folders: AgentScopes['folders'],
  need: 'read' | 'write',
): { allowed: true; norm: string } | { allowed: false; reason: string } {
  const n = normalizeAgentPath(p);
  if (!n) return { allowed: false, reason: 'invalid_path' };
  for (const f of folders) {
    const fp = normalizeAgentPath(f.path);
    if (!fp || !isInside(n, fp)) continue;
    if (need === 'write' && f.mode !== 'write') return { allowed: false, reason: 'folder_read_only' };
    return { allowed: true, norm: n.norm };
  }
  return { allowed: false, reason: 'path_not_in_scope' };
}

/** Host part of an allowlist pattern ("https://*.minhan.vn/x" → "*.minhan.vn"). */
function patternHost(pattern: string): string | null {
  let p = pattern.trim().toLowerCase();
  if (!p) return null;
  p = p.replace(/^[a-z][a-z0-9+.-]*:\/\//, '');
  p = p.split('/')[0] ?? '';
  p = p.split(':')[0] ?? '';
  p = p.replace(/\.+$/, '');
  if (!p) return null;
  if (p.startsWith('*.')) {
    const rest = p.slice(2);
    if (!rest || rest.includes('*')) return null;
    try {
      return `*.${new URL(`http://${rest}`).hostname}`;
    } catch {
      return null;
    }
  }
  if (p.includes('*')) return null;
  try {
    return new URL(`http://${p}`).hostname;
  } catch {
    return null;
  }
}

export function urlAllowed(
  url: string,
  patterns: string[],
): { allowed: true; host: string } | { allowed: false; reason: string } {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return { allowed: false, reason: 'invalid_url' };
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return { allowed: false, reason: 'scheme_not_allowed' };
  const host = u.hostname.toLowerCase().replace(/\.+$/, '');
  for (const raw of patterns) {
    const p = patternHost(raw);
    if (!p) continue;
    if (p.startsWith('*.')) {
      const suffix = p.slice(1); // ".minhan.vn"
      if (host.endsWith(suffix) && host.length > suffix.length) return { allowed: true, host };
    } else if (host === p) {
      return { allowed: true, host };
    }
  }
  return { allowed: false, reason: 'url_not_in_allowlist' };
}

export const DEFAULT_SCOPES: AgentScopes = {
  folders: [],
  web: [],
  apps: [],
  trashOnly: true,
  hours: 'always',
  emailExternal: false,
  shell: false,
};

/** Tool → required capability. */
export const TOOL_KIND: Record<string, 'screen' | 'read' | 'write' | 'trash' | 'shell' | 'web' | 'delete'> = {
  screenshot: 'screen',
  click: 'screen',
  type_text: 'screen',
  press_keys: 'screen',
  list_files: 'read',
  read_file: 'read',
  write_file: 'write',
  move_to_trash: 'trash',
  delete_file: 'delete',
  run_command: 'shell',
  open_url: 'web',
};

/** Office hours = 08:00–18:00 in the org timezone. */
export function withinOfficeHours(now: Date, timezone: string): boolean {
  let hour: number;
  try {
    hour = Number(
      new Intl.DateTimeFormat('en-GB', { hour: '2-digit', hourCycle: 'h23', timeZone: timezone }).format(now),
    );
  } catch {
    hour = now.getUTCHours() + 7;
  }
  return hour >= 8 && hour < 18;
}

/**
 * Pure decision (no DB, no audit). agents.authorizeAction wraps this with loading + auditing.
 */
export function decideAction(
  input: { status: string; orgHalted: boolean; scopes: AgentScopes; timezone: string; now: Date },
  action: { tool: string; path?: string; url?: string; app?: string },
): { allowed: true } | { allowed: false; reason: string } {
  if (input.orgHalted) return { allowed: false, reason: 'org_agents_stopped' };
  if (input.status !== 'active') return { allowed: false, reason: `agent_${input.status}` };
  const kind = TOOL_KIND[action.tool];
  if (!kind) return { allowed: false, reason: 'unknown_tool' };
  const s = input.scopes;
  if (s.hours === 'office' && !withinOfficeHours(input.now, input.timezone))
    return { allowed: false, reason: 'outside_hours' };
  if (action.app !== undefined && action.app !== '') {
    const app = action.app.trim().toLowerCase();
    if (!s.apps.some((a) => a.trim().toLowerCase() === app)) return { allowed: false, reason: 'app_not_allowed' };
  }
  switch (kind) {
    case 'screen':
      return { allowed: true };
    case 'read':
    case 'write':
    case 'trash': {
      if (!action.path) return { allowed: false, reason: 'path_required' };
      const r = pathAllowed(action.path, s.folders, kind === 'read' ? 'read' : 'write');
      return r.allowed ? { allowed: true } : r;
    }
    case 'delete': {
      if (s.trashOnly) return { allowed: false, reason: 'trash_only' };
      if (!action.path) return { allowed: false, reason: 'path_required' };
      const r = pathAllowed(action.path, s.folders, 'write');
      return r.allowed ? { allowed: true } : r;
    }
    case 'shell':
      return s.shell ? { allowed: true } : { allowed: false, reason: 'shell_not_allowed' };
    case 'web': {
      if (!action.url) return { allowed: false, reason: 'url_required' };
      const r = urlAllowed(action.url, s.web);
      return r.allowed ? { allowed: true } : r;
    }
  }
}
