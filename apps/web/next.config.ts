import type { NextConfig } from 'next';
import { securityHeaders } from './security-headers.mjs';

// Production headers come from server.mjs (read at start, not frozen into the build).
const isDev = process.env.NODE_ENV !== 'production';

const nextConfig: NextConfig = {
  // Optional separate build directory (e.g. to build/test next to a running server); default .next.
  distDir: process.env.NEXT_DIST_DIR || '.next',
  generateBuildId: () => process.env.PC_BUILD_ID || null,
  poweredByHeader: false,
  reactStrictMode: true,
  transpilePackages: ['@pc/core', '@pc/i18n', '@pc/protocol'],
  serverExternalPackages: ['pg', 'pg-native', '@simplewebauthn/server', 'otplib', 'nodemailer'],
  async headers() {
    return [
      ...(isDev ? [{ source: '/:path*', headers: securityHeaders() }] : []),
      // The service worker must be revalidated on every load so a new build replaces the cached shell.
      { source: '/sw.js', headers: [{ key: 'Cache-Control', value: 'no-cache' }] },
    ];
  },
};

export default nextConfig;
