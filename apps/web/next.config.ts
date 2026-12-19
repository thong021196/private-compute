import type { NextConfig } from 'next';

const isDev = process.env.NODE_ENV !== 'production';
/** Only force HTTPS (HSTS, upgrade-insecure-requests) when the app is actually served over HTTPS. */
const isHttps = (process.env.APP_URL ?? '').startsWith('https://');
const gatewayWs = process.env.GATEWAY_PUBLIC_WS ?? 'ws://localhost:4000';
const gatewayHttp = gatewayWs.replace(/^ws/, 'http');

/**
 * Content Security Policy. Next.js inlines small bootstrap scripts, so script-src needs
 * 'unsafe-inline' unless nonces are used (which would force dynamic rendering everywhere).
 * Everything else is locked to self, plus the gateway for the desktop tunnel.
 */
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

const securityHeaders = [
  { key: 'Content-Security-Policy', value: csp },
  { key: 'X-Content-Type-Options', value: 'nosniff' },
  { key: 'X-Frame-Options', value: 'DENY' },
  { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
  { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=(), payment=(), usb=()' },
  { key: 'Cross-Origin-Opener-Policy', value: 'same-origin' },
  ...(isHttps ? [{ key: 'Strict-Transport-Security', value: 'max-age=63072000; includeSubDomains' }] : []),
];

const nextConfig: NextConfig = {
  // Optional separate build directory (e.g. to build/test next to a running server); default .next.
  distDir: process.env.NEXT_DIST_DIR || '.next',
  poweredByHeader: false,
  reactStrictMode: true,
  transpilePackages: ['@pc/core', '@pc/i18n', '@pc/protocol'],
  serverExternalPackages: ['pg', 'pg-native', '@simplewebauthn/server', 'otplib', 'nodemailer'],
  async headers() {
    return [
      { source: '/:path*', headers: securityHeaders },
      // The service worker must be revalidated on every load so a new build replaces the cached shell.
      { source: '/sw.js', headers: [{ key: 'Cache-Control', value: 'no-cache' }] },
    ];
  },
};

export default nextConfig;
