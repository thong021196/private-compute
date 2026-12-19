import { isAppError, sso } from '@pc/core';
import { z } from 'zod';
import { handler, redirectTo, ssoStateCookie } from '@/lib/api';

/**
 * Browser navigation (link or `location.assign`, not a <form>: CSP form-action blocks cross-origin redirects):
 * `GET /api/v1/auth/sso/start?connection=sso_…&locale=vi&email=…` → 302 to the identity provider.
 * Failures → 302 to `/{locale}/login?sso_error=<reason>`.
 */
export const GET = handler(
  {
    auth: 'none',
    query: z.object({
      connection: z.string().max(64).optional(),
      locale: z.enum(['en', 'vi']).optional(),
      email: z.string().max(254).optional(),
    }),
  },
  async ({ db, query, ip }) => {
    const locale = query.locale ?? 'vi';
    try {
      const r = await sso.startLogin(db, {
        connectionId: query.connection ?? '',
        locale,
        emailHint: query.email && /^[^\s@]+@[^\s@]+$/.test(query.email) ? query.email : undefined,
        ip,
      });
      const res = new Response(null, {
        status: 302,
        headers: { location: r.redirectUrl, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' },
      });
      res.headers.append('set-cookie', ssoStateCookie(r.browserBinding));
      return res;
    } catch (e) {
      const reason = isAppError(e) ? String(e.details?.reason ?? e.code.toLowerCase()) : 'sso_failed';
      if (!isAppError(e)) console.error('[api] sso start failed:', e instanceof Error ? e.message : e);
      return redirectTo(`/${locale}/login?sso_error=${encodeURIComponent(reason)}`);
    }
  },
);
