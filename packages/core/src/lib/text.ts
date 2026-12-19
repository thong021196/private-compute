/**
 * Text helpers. fold() mirrors the SQL function pc_fold() (migration 0000) so that
 * "may cua lan" matches "Máy của Lan".
 */
export function fold(s: string): string {
  return s
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[đĐ]/g, 'd')
    .replace(/[øØ]/g, 'o')
    .replace(/[łŁ]/g, 'l')
    .toLowerCase();
}

/** NFC + trim + collapse inner whitespace. Use for every user-supplied display name. */
export function cleanName(s: string): string {
  return s.normalize('NFC').replace(/\s+/g, ' ').trim();
}

export function normalizeEmail(s: string): string {
  return s.normalize('NFC').trim().toLowerCase();
}

export function slugify(s: string, max = 40): string {
  const base = fold(s)
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, max)
    .replace(/-+$/g, '');
  return base || 'x';
}

/** Vietnamese names put the given name last ("Trần Lan" → "Lan"); English first ("Jane Doe" → "Jane"). */
export function shortName(name: string, locale: string): string {
  const parts = cleanName(name).split(' ').filter(Boolean);
  if (parts.length === 0) return name;
  return (locale === 'vi' ? parts[parts.length - 1] : parts[0]) ?? name;
}

export function defaultMachineName(ownerName: string, locale: string): string {
  const s = shortName(ownerName, locale);
  return locale === 'vi' ? `Máy của ${s}` : `${s}'s computer`;
}

/** Escapes LIKE wildcards (backslash is the ESCAPE char). */
export function escapeLike(s: string): string {
  return s.replace(/[\\%_]/g, (c) => `\\${c}`);
}

/** Splits a search query into at most 6 tokens of at most 64 chars. */
export function searchTokens(q: string | undefined | null): string[] {
  if (!q) return [];
  return q
    .normalize('NFC')
    .split(/\s+/)
    .map((t) => t.trim())
    .filter(Boolean)
    .slice(0, 6)
    .map((t) => t.slice(0, 64));
}

/** Prevents CSV formula injection and quotes a CSV cell. */
export function csvCell(v: unknown): string {
  let s =
    v === null || v === undefined
      ? ''
      : typeof v === 'string'
        ? v
        : v instanceof Date
          ? v.toISOString()
          : JSON.stringify(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
