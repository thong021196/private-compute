import { isAppError, sso } from '@pc/core';
import { z } from 'zod';
import { clearSsoStateCookie, handler, readCookie, redirectTo, SSO_STATE_COOKIE, sessionCookie } from '@/lib/api';

/**
 * Identity provider → here (register `${APP_URL}/api/v1/auth/sso/callback` as the redirect URI).
 * Success: pre-MFA session cookie + 302 to the MFA step (`/{locale}/login?mfa=1|setup&next=/{locale}/app|me`).
 * Failure: 302 to `/{locale}/login?sso_error=<reason>` (audited as auth.sso_login failed).
 */
export const GET = handler(
  {
    auth: 'none',
    query: z.object({
      code: z.string().max(4096).optional(),
      state: z.string().max(200).optional(),
      error: z.string().max(200).optional(),
      error_description: z.string().max(2000).optional(),
      locale: z.enum(['en', 'vi']).optional(),
    }),
  },
  async ({ req, db, query, ip, userAgent }) => {
    try {
      const r = await sso.completeLogin(db, {
        code: query.code,
        state: query.state,
        error: query.error,
        browserBinding: readCookie(req, SSO_STATE_COOKIE),
        ip,
        userAgent,
      });
      return redirectTo(r.redirect, [sessionCookie(r.sessionToken), clearSsoStateCookie()]);
    } catch (e) {
      const details = isAppError(e) ? e.details : undefined;
      // Locale of the login transaction when known, else the UI language cookie (pc_locale), else Vietnamese.
      const cookieLocale = readCookie(req, 'pc_locale');
      const locale =
        details?.locale === 'en' || details?.locale === 'vi'
          ? details.locale
          : (query.locale ?? (cookieLocale === 'en' ? 'en' : 'vi'));
      const reason = isAppError(e) ? String(details?.reason ?? e.code.toLowerCase()) : 'sso_failed';
      if (!isAppError(e)) console.error('[api] sso callback failed:', e instanceof Error ? e.message : e);
      return redirectTo(`/${locale}/login?sso_error=${encodeURIComponent(reason)}`, [clearSsoStateCookie()]);
    }
  },
);
