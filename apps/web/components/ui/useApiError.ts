'use client';

import { useCallback } from 'react';
import { ApiError } from '@/lib/client-api';
import { useT } from '../i18n/I18nProvider';

/** Maps any thrown error to a translated, user-facing message (errors.<CODE>). Stable identity. */
export function useApiError() {
  const { td, t } = useT();
  return useCallback(
    (e: unknown): string => {
      if (e instanceof ApiError) {
        const reason = typeof e.details?.reason === 'string' ? e.details.reason : null;
        // Validation errors may name the offending entries (e.g. office networks): show them.
        const invalid = Array.isArray(e.details?.invalid)
          ? (e.details.invalid as { value?: unknown }[])
              .map((x) => (typeof x?.value === 'string' ? x.value : ''))
              .filter(Boolean)
              .slice(0, 5)
          : [];
        const suffix = invalid.length ? ` (${invalid.join(', ')})` : '';
        if (reason) {
          const byReason = td(`errors.reason.${reason}`, undefined, '');
          if (byReason) return byReason + suffix;
        }
        return td(`errors.${e.code}`, e.details as Record<string, string | number> | undefined, t('errors.UNKNOWN'));
      }
      return t('errors.UNKNOWN');
    },
    [td, t],
  );
}
