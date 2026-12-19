import { describe, expect, it } from 'vitest';
import en from '../messages/en.json';
import vi from '../messages/vi.json';
import {
  createT,
  flatten,
  formatBytes,
  formatCalendar,
  formatDate,
  formatDisk,
  formatMessage,
  formatNumber,
  formatRam,
  formatTime,
  getMessages,
  isLocale,
  locales,
  normalizeSearch,
  placeholders,
} from './index';

const flatEn = flatten(en);
const flatVi = flatten(vi);

describe('message parity', () => {
  it('has the same key set in en and vi', () => {
    const a = Object.keys(flatEn).sort();
    const b = Object.keys(flatVi).sort();
    expect(a.filter((k) => !(k in flatVi))).toEqual([]);
    expect(b.filter((k) => !(k in flatEn))).toEqual([]);
    expect(a.length).toBeGreaterThan(200);
  });

  it('uses the same placeholders in both locales', () => {
    const mismatches: string[] = [];
    for (const [k, v] of Object.entries(flatEn)) {
      const w = flatVi[k];
      if (w === undefined) continue;
      if (placeholders(v).join(',') !== placeholders(w).join(','))
        mismatches.push(`${k}: ${placeholders(v)} vs ${placeholders(w)}`);
    }
    expect(mismatches).toEqual([]);
  });

  it('has no empty strings and balanced braces', () => {
    const bad: string[] = [];
    for (const [k, v] of [...Object.entries(flatEn), ...Object.entries(flatVi)]) {
      if (!v.trim()) bad.push(`${k}: empty`);
      let depth = 0;
      for (const c of v) {
        if (c === '{') depth++;
        if (c === '}') depth--;
        if (depth < 0) break;
      }
      if (depth !== 0) bad.push(`${k}: unbalanced`);
    }
    expect(bad).toEqual([]);
  });

  it('maps every core error code', () => {
    for (const code of [
      'UNAUTHENTICATED',
      'MFA_REQUIRED',
      'FORBIDDEN',
      'NOT_FOUND',
      'VALIDATION',
      'CONFLICT',
      'RATE_LIMITED',
      'CAPACITY',
      'CONSENT_REQUIRED',
      'POLICY',
      'INTERNAL',
    ]) {
      expect(flatEn[`errors.${code}`], code).toBeTruthy();
      expect(flatVi[`errors.${code}`], code).toBeTruthy();
    }
  });
});

describe('createT', () => {
  it('interpolates variables and formats numbers per locale', () => {
    expect(formatMessage('Hello {name}', { name: 'Lan' }, 'en')).toBe('Hello Lan');
    expect(formatMessage('{n} orgs', { n: 3000 }, 'vi')).toBe('3.000 orgs');
    expect(formatMessage('{n} orgs', { n: 3000 }, 'en')).toBe('3,000 orgs');
    expect(formatMessage('Missing {x}', {}, 'en')).toBe('Missing {x}');
  });

  it('supports plurals with exact matches and # substitution', () => {
    const tpl = '{count, plural, =0 {No computers} one {# computer} other {# computers}}';
    expect(formatMessage(tpl, { count: 0 }, 'en')).toBe('No computers');
    expect(formatMessage(tpl, { count: 1 }, 'en')).toBe('1 computer');
    expect(formatMessage(tpl, { count: 1200 }, 'en')).toBe('1,200 computers');
    expect(formatMessage('{count, plural, other {# máy}}', { count: 2 }, 'vi')).toBe('2 máy');
    expect(formatMessage('{count, plural, one {# by {who}} other {# by {who}}}', { count: 2, who: 'Lan' }, 'en')).toBe(
      '2 by Lan',
    );
  });

  it('supports select', () => {
    expect(formatMessage('{mode, select, view {view only} other {control}}', { mode: 'view' }, 'en')).toBe('view only');
  });

  it('returns the key when missing and resolves real keys', () => {
    const t = createT(getMessages('en'), 'en');
    expect(t('common.save')).toBe('Save');
    expect(createT(getMessages('vi'), 'vi')('common.save')).toBe('Lưu');
    // @ts-expect-error unknown key is a compile error
    expect(t('nope.nothing')).toBe('nope.nothing');
  });

  it('extracts placeholders', () => {
    expect(placeholders('{a} and {count, plural, one {# x} other {# y}} {b}')).toEqual(['a', 'b', 'count']);
  });
});

describe('format helpers', () => {
  const at = new Date('2026-12-19T03:24:00Z'); // 10:24 in Ho Chi Minh City
  it('formats in the org timezone', () => {
    expect(formatTime(at, 'vi', 'Asia/Ho_Chi_Minh')).toBe('10:24');
    expect(formatDate(at, 'vi', 'Asia/Ho_Chi_Minh')).toBe('19/12/2026');
    expect(formatDate(at, 'en', 'Asia/Ho_Chi_Minh')).toBe('Dec 19, 2026');
    expect(formatTime(at, 'en', 'UTC')).toBe('03:24');
  });
  it('formats calendar labels', () => {
    const now = new Date('2026-12-19T09:00:00Z');
    expect(formatCalendar(at, 'vi', 'Asia/Ho_Chi_Minh', now)).toBe('Hôm nay 10:24');
    expect(formatCalendar(new Date('2026-12-18T15:00:00Z'), 'en', 'Asia/Ho_Chi_Minh', now)).toBe('Yesterday 22:00');
  });
  it('groups numbers and sizes per locale', () => {
    expect(formatNumber(100000, 'vi')).toBe('100.000');
    expect(formatNumber(100000, 'en')).toBe('100,000');
    expect(formatBytes(4.2 * 1024 ** 3, 'vi')).toBe('4,2 GB');
    expect(formatBytes(4.2 * 1024 ** 3, 'en')).toBe('4.2 GB');
    expect(formatRam(12288, 'en')).toBe('12 GB');
    expect(formatDisk(1640, 'vi')).toBe('1,64 TB');
  });
  it('normalises Vietnamese search text', () => {
    expect(normalizeSearch('Máy của Lan')).toBe('may cua lan');
    expect(normalizeSearch('Đỗ Hà')).toBe('do ha');
  });
  it('knows its locales', () => {
    expect(locales).toEqual(['vi', 'en']);
    expect(isLocale('vi')).toBe(true);
    expect(isLocale('fr')).toBe(false);
  });
});
