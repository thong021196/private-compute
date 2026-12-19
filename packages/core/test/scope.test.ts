import { describe, expect, it } from 'vitest';
import type { AgentScopes } from '../src/contracts';
import { decideAction, normalizeAgentPath, pathAllowed, urlAllowed, withinOfficeHours } from '../src/lib/scope';

const folders: AgentScopes['folders'] = [
  { path: 'D:\\KeToan\\2025', mode: 'write' },
  { path: 'D:\\KeToan\\MauBieu', mode: 'read' },
  { path: '/sandbox/a', mode: 'write' },
  { path: '/srv/data', mode: 'read' },
];

describe('normalizeAgentPath', () => {
  it('normalises Windows and POSIX paths', () => {
    expect(normalizeAgentPath('d:/KeToan//2025/')?.norm).toBe('D:\\KeToan\\2025');
    expect(normalizeAgentPath('D:\\KeToan\\..\\Secret')?.norm).toBe('D:\\Secret');
    expect(normalizeAgentPath('/sandbox/a/../../etc')?.norm).toBe('/etc');
    expect(normalizeAgentPath('/sandbox/./a/b/')?.norm).toBe('/sandbox/a/b');
  });
  it('rejects relative, UNC, device, ADS, 8.3 and NUL paths', () => {
    for (const p of [
      'KeToan\\2025',
      '../etc',
      '\\\\server\\share\\x',
      '\\\\?\\D:\\KeToan',
      'D:\\KeToan\\a.txt:secret',
      'D:\\KETOAN~1\\x',
      '/a\0b',
      '',
      'D:\\a*b',
    ]) {
      expect(normalizeAgentPath(p), p).toBeNull();
    }
  });
});

describe('pathAllowed (traversal protection)', () => {
  it.each([
    ['D:\\KeToan\\2025\\HoaDon_T11.xlsx', 'write', true],
    ['d:\\ketoan\\2025\\hoadon.xlsx', 'write', true], // Windows is case-insensitive
    ['D:/KeToan/2025/sub/x.pdf', 'read', true],
    ['D:\\KeToan\\MauBieu\\mau.docx', 'read', true],
    ['D:\\KeToan\\MauBieu\\mau.docx', 'write', false],
    ['D:\\KeToan\\..\\Secret', 'read', false],
    ['D:\\KeToan\\2025\\..\\..\\Secret\\x', 'read', false],
    ['D:\\KeToan\\2025.', 'write', true], // trailing dot is the same folder on Windows
    ['D:\\KeToan\\2025-old\\x', 'read', false], // prefix but not inside
    ['C:\\KeToan\\2025\\x', 'read', false],
    ['/sandbox/a/../../etc', 'read', false],
    ['/sandbox/a/../../etc/passwd', 'read', false],
    ['/sandbox/a/notes.txt', 'write', true],
    ['/sandbox/ab/x', 'read', false],
    ['/srv/data/report.csv', 'read', true],
    ['/srv/data/report.csv', 'write', false],
    ['/SRV/data/report.csv', 'read', false], // POSIX is case-sensitive
  ] as const)('%s (%s) → %s', (p, need, ok) => {
    expect(pathAllowed(p, folders, need).allowed).toBe(ok);
  });
  it('reports a reason when blocked', () => {
    expect(pathAllowed('D:\\KeToan\\MauBieu\\x', folders, 'write')).toEqual({
      allowed: false,
      reason: 'folder_read_only',
    });
    expect(pathAllowed('D:\\Other', folders, 'read')).toEqual({ allowed: false, reason: 'path_not_in_scope' });
    expect(pathAllowed('relative', folders, 'read')).toEqual({ allowed: false, reason: 'invalid_path' });
  });
});

describe('urlAllowed', () => {
  const web = ['hoadondientu.gdt.gov.vn', '*.minhan.vn', 'https://portal.example.com/path'];
  it.each([
    ['https://hoadondientu.gdt.gov.vn/tra-cuu', true],
    ['https://HOADONDIENTU.gdt.gov.vn', true],
    ['https://erp.minhan.vn/x', true],
    ['https://a.b.minhan.vn', true],
    ['https://minhan.vn', false], // wildcard covers subdomains only
    ['https://evilminhan.vn', false],
    ['https://minhan.vn.evil.com', false],
    ['https://minhan.vn@evil.com/', false], // userinfo trick
    ['https://portal.example.com/other', true],
    ['ftp://erp.minhan.vn', false],
    ['javascript:alert(1)', false],
    ['not a url', false],
    ['https://tygia.example.vn', false],
  ] as const)('%s → %s', (u, ok) => {
    expect(urlAllowed(u, web).allowed).toBe(ok);
  });
  it('empty allowlist blocks everything', () => {
    expect(urlAllowed('https://erp.minhan.vn', [])).toEqual({ allowed: false, reason: 'url_not_in_allowlist' });
  });
});

describe('decideAction', () => {
  const scopes: AgentScopes = {
    folders,
    web: ['*.minhan.vn'],
    apps: ['Excel'],
    trashOnly: true,
    hours: 'always',
    emailExternal: false,
    shell: false,
  };
  const base = {
    status: 'active',
    orgHalted: false,
    scopes,
    timezone: 'Asia/Ho_Chi_Minh',
    now: new Date('2026-12-19T03:00:00Z'),
  };
  it('allows in-scope actions and blocks the rest with reasons', () => {
    expect(decideAction(base, { tool: 'screenshot' })).toEqual({ allowed: true });
    expect(decideAction(base, { tool: 'read_file', path: 'D:\\KeToan\\2025\\a.xlsx' })).toEqual({ allowed: true });
    expect(decideAction(base, { tool: 'write_file', path: 'D:\\KeToan\\MauBieu\\a.xlsx' })).toEqual({
      allowed: false,
      reason: 'folder_read_only',
    });
    expect(decideAction(base, { tool: 'move_to_trash', path: 'D:\\KeToan\\2025\\dup.xlsx' })).toEqual({
      allowed: true,
    });
    expect(decideAction(base, { tool: 'delete_file', path: 'D:\\KeToan\\2025\\dup.xlsx' })).toEqual({
      allowed: false,
      reason: 'trash_only',
    });
    expect(decideAction(base, { tool: 'read_file' })).toEqual({ allowed: false, reason: 'path_required' });
    expect(decideAction(base, { tool: 'run_command' })).toEqual({ allowed: false, reason: 'shell_not_allowed' });
    expect(decideAction({ ...base, scopes: { ...scopes, shell: true } }, { tool: 'run_command' })).toEqual({
      allowed: true,
    });
    expect(decideAction(base, { tool: 'open_url', url: 'https://erp.minhan.vn' })).toEqual({ allowed: true });
    expect(decideAction(base, { tool: 'open_url', url: 'https://tygia.example.vn' })).toEqual({
      allowed: false,
      reason: 'url_not_in_allowlist',
    });
    expect(decideAction(base, { tool: 'click', app: 'excel' })).toEqual({ allowed: true });
    expect(decideAction(base, { tool: 'click', app: 'Zalo' })).toEqual({ allowed: false, reason: 'app_not_allowed' });
    expect(decideAction(base, { tool: 'format_disk' })).toEqual({ allowed: false, reason: 'unknown_tool' });
  });
  it('blocks paused, stopped and org-halted agents', () => {
    expect(decideAction({ ...base, status: 'paused' }, { tool: 'screenshot' })).toEqual({
      allowed: false,
      reason: 'agent_paused',
    });
    expect(decideAction({ ...base, status: 'stopped' }, { tool: 'screenshot' })).toEqual({
      allowed: false,
      reason: 'agent_stopped',
    });
    expect(decideAction({ ...base, orgHalted: true }, { tool: 'screenshot' })).toEqual({
      allowed: false,
      reason: 'org_agents_stopped',
    });
  });
  it('enforces office hours in the org timezone', () => {
    const office = { ...base, scopes: { ...scopes, hours: 'office' as const } };
    expect(decideAction({ ...office, now: new Date('2026-12-19T03:00:00Z') }, { tool: 'screenshot' })).toEqual({
      allowed: true,
    }); // 10:00 VN
    expect(decideAction({ ...office, now: new Date('2026-12-19T14:00:00Z') }, { tool: 'screenshot' })).toEqual({
      allowed: false,
      reason: 'outside_hours',
    }); // 21:00 VN
    expect(withinOfficeHours(new Date('2026-12-19T00:59:00Z'), 'Asia/Ho_Chi_Minh')).toBe(false); // 07:59
    expect(withinOfficeHours(new Date('2026-12-19T01:00:00Z'), 'Asia/Ho_Chi_Minh')).toBe(true); // 08:00
  });
});
