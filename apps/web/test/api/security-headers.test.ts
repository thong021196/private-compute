import { describe, expect, it } from 'vitest';
import { securityHeaders } from '../../security-headers.mjs';

const h = (env: Record<string, string>) =>
  Object.fromEntries(
    securityHeaders({ NODE_ENV: 'production', ...env } as NodeJS.ProcessEnv).map((x) => [x.key, x.value]),
  );

describe('security headers', () => {
  it('follow the running server, so one build works at any gateway address', () => {
    const a = h({ APP_URL: 'https://app.a.vn', GATEWAY_PUBLIC_WS: 'wss://gw.a.vn' });
    expect(a['Content-Security-Policy']).toContain("connect-src 'self' wss://gw.a.vn https://gw.a.vn;");
    expect(a['Content-Security-Policy']).not.toContain('unsafe-eval');
    expect(a['Content-Security-Policy']).toContain("frame-ancestors 'none'");
    expect(a['Strict-Transport-Security']).toBeTruthy();
    const b = h({ APP_URL: 'http://10.0.0.1:3000', GATEWAY_PUBLIC_WS: 'ws://10.0.0.1:4000' });
    expect(b['Content-Security-Policy']).toContain('ws://10.0.0.1:4000 http://10.0.0.1:4000');
    expect(b['Strict-Transport-Security']).toBeUndefined();
  });
});
