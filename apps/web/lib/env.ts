import 'server-only';

/** Public URLs shown in install commands. */
export const publicUrls = () => ({
  appUrl: (process.env.APP_URL ?? 'http://localhost:3000').replace(/\/$/, ''),
  gatewayUrl: (process.env.GATEWAY_URL ?? 'http://localhost:4000').replace(/\/$/, ''),
  gatewayWs: (process.env.GATEWAY_PUBLIC_WS ?? 'ws://localhost:4000').replace(/\/$/, ''),
});
