/**
 * Security headers, built from the environment of the RUNNING server.
 *
 * They must not be baked in at build time: `next build` freezes the result of next.config's headers(), and one
 * image is deployed under many addresses. (With a frozen connect-src the browser refuses to open any desktop.)
 * Used by server.mjs in production and by next.config.ts for `next dev`.
 *
 * Next.js inlines small bootstrap scripts, so script-src needs 'unsafe-inline' unless nonces are used (which would
 * force dynamic rendering everywhere). Everything else is locked to self, plus the gateway for the desktop tunnel.
 * @param {NodeJS.ProcessEnv} env
 * @returns {{ key: string, value: string }[]}
 */
export function securityHeaders(env = process.env) {
  const isDev = env.NODE_ENV !== 'production';
  // Only force HTTPS (HSTS, upgrade-insecure-requests) when the app is actually served over HTTPS.
  const isHttps = (env.APP_URL ?? '').startsWith('https://');
  const gatewayWs = new URL(env.GATEWAY_PUBLIC_WS || 'ws://localhost:4000').origin;
  const gatewayHttp = gatewayWs.replace(/^ws/, 'http');
  const csp = [
    "default-src 'self'",
    `script-src 'self' 'unsafe-inline'${isDev ? " 'unsafe-eval'" : ''}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    `connect-src 'self' ${gatewayWs} ${gatewayHttp}${isDev ? ' ws://localhost:* ws://127.0.0.1:*' : ''}`,
    "media-src 'self' blob:",
    "worker-src 'self' blob:",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    ...(isHttps ? ['upgrade-insecure-requests'] : []),
  ].join('; ');
  return [
    { key: 'Content-Security-Policy', value: csp },
    { key: 'X-Content-Type-Options', value: 'nosniff' },
    { key: 'X-Frame-Options', value: 'DENY' },
    { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
    { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=(), payment=(), usb=()' },
    { key: 'Cross-Origin-Opener-Policy', value: 'same-origin' },
    ...(isHttps ? [{ key: 'Strict-Transport-Security', value: 'max-age=63072000; includeSubDomains' }] : []),
  ];
}
