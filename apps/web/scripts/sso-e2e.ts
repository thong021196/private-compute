/**
 * End-to-end company sign-in (SSO) against a fake OpenID Connect provider, through the real UI:
 *   admin connects the provider in Settings › Security (check passes, turned on), domain verified (simulated DNS),
 *   a new employee signs in with SSO → JIT account → sets up the authenticator app → lands on /me,
 *   signs out, signs in again with SSO → second step → /me. Cleans up the connection.
 *
 * Needs a development server (http identity providers are allowed on loopback outside production):
 *   APP_URL=http://localhost:3200 DATABASE_URL=… npx next dev -p 3200      (in apps/web)
 *   BASE=http://localhost:3200 npx tsx apps/web/scripts/sso-e2e.ts --shots docs/screenshots
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { startFakeOidc } from '@pc/core/testing';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright') as typeof import('playwright');
const { generate } = require('otplib') as { generate: (o: { secret: string }) => Promise<string> };

const BASE = process.env.BASE ?? 'http://localhost:3200';
const DB = process.env.DATABASE_URL ?? 'postgres://pc@127.0.0.1:54329/pc_webdev';
const L = process.env.LOCALE ?? 'vi';
const OWNER_SECRET = 'PCDEMOMINHANTOTPSECRETKEYABCDEFG';
const args = process.argv.slice(2);
const shots = (args.includes('--shots') ? args[args.indexOf('--shots') + 1] : undefined) ?? '/tmp/pc-sso-e2e';
mkdirSync(shots, { recursive: true });
const psql = (q: string) => execFileSync('psql', [DB, '-Atc', q], { encoding: 'utf8' }).trim();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const domain = 'pc-sso-e2e.vn';
const email = `an.${Date.now() % 1e6}@${domain}`;
const results: { name: string; ok: boolean; error?: string }[] = [];
const step = async (name: string, fn: () => Promise<void>) => {
  const t0 = Date.now();
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`PASS ${name} (${Date.now() - t0} ms)`);
  } catch (e) {
    results.push({ name, ok: false, error: String((e as Error)?.message ?? e).slice(0, 400) });
    console.log(`FAIL ${name}: ${String((e as Error)?.message ?? e).slice(0, 400)}`);
    throw e;
  }
};

async function codeFor(to: string, since: number) {
  for (let i = 0; i < 40; i++) {
    const c = psql(
      `select coalesce(meta->>'code', substring(subject from '^([0-9]{6})')) from outbox where "to"='${to}' and created_at > to_timestamp(${since / 1000 - 5}) order by created_at desc limit 1`,
    );
    if (c) return c;
    await sleep(300);
  }
  throw new Error(`no code for ${to}`);
}

async function main() {
  const fake = await startFakeOidc();
  const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', headless: true });
  psql(`delete from sso_domains where domain='${domain}'`);
  psql(`delete from sso_connections where '${domain}' = any(allowed_domains)`);
  let secret = '';
  try {
    // Owner session (dev server: pages compile on first visit, so timeouts are generous).
    const ownerFile = '/tmp/pc-sso-e2e-owner.json';
    const owner = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      ...(existsSync(ownerFile) ? { storageState: ownerFile } : {}),
    });
    owner.setDefaultTimeout(90_000);
    const page = await owner.newPage();
    const me = await page.request.get(`${BASE}/api/v1/me`);
    const meJson = me.ok() ? await me.json() : null;
    if (!meJson?.session?.mfaPassed || Date.parse(meJson.session.expiresAt) < Date.now() + 600_000) {
      await page.goto(`${BASE}/${L}/login`);
      await page.fill('input[type=email]', 'minh@minhan.vn');
      const t0 = Date.now();
      await page.click('button[type=submit]');
      await page.waitForSelector('input[autocomplete="one-time-code"]');
      await page.fill('input[autocomplete="one-time-code"]', await codeFor('minh@minhan.vn', t0));
      await page.click('button[type=submit]');
      await page.waitForFunction(
        () => document.querySelector<HTMLInputElement>('input[autocomplete="one-time-code"]')?.value === '',
      );
      await page.fill('input[autocomplete="one-time-code"]', await generate({ secret: OWNER_SECRET }));
      await page.click('button[type=submit]');
      await page.waitForURL((u) => !u.pathname.endsWith('/login'));
    }
    await owner.storageState({ path: ownerFile });

    await step('admin connects a generic OIDC provider: check passes, turned on, DNS step', async () => {
      await page.goto(`${BASE}/${L}/app/settings/security`);
      await page.locator('section[aria-labelledby="sso-h"] button[aria-label*="OIDC"]').click();
      const dlg = page.locator('[role="dialog"]');
      await dlg.locator('.m-f .btn-primary').click();
      await dlg.locator('input.input:not(.mono)').first().fill('Fake IdP');
      await dlg.locator('input[type=url]').fill(fake.issuer);
      await dlg.locator('input.mono:not([type=url]):not([type=password])').first().fill(fake.clientId);
      await dlg.locator('input[type=password]').fill(fake.clientSecret);
      await dlg.locator('textarea').fill(domain);
      await dlg.locator('input.chk').check(); // create accounts automatically
      await dlg.locator('.m-f .btn-primary').click();
      await dlg.locator('.note', { hasText: /kết nối được|can reach/ }).waitFor();
      await page.screenshot({ path: path.join(shots, `sso-check-ok-${L}.png`) });
      await dlg.locator('.m-f .btn-primary').click(); // turn on now
      await dlg.locator('code', { hasText: `_pc-verification.${domain}` }).waitFor();
      // DNS cannot be reached from here: mark the claim verified the way a passing TXT check would.
      psql(`update sso_domains set verified_at = now() where domain='${domain}'`);
      await dlg.locator('.m-f .btn-primary').click();
      await page.reload();
      await page
        .locator('section[aria-labelledby="sso-h"] .li', { hasText: domain })
        .locator('.badge.b-green', { hasText: domain })
        .waitFor();
      await page.screenshot({ path: path.join(shots, `sso-connected-${L}.png`) });
    });

    const signInWithSso = async (ctx: import('playwright').BrowserContext) => {
      const p = await ctx.newPage();
      // The identity provider has no login page here: answer its authorization request for the test user.
      await p.route('**/api/v1/auth/sso/start**', async (route) => {
        const r = await ctx.request.get(route.request().url(), { maxRedirects: 0 });
        const location = r.headers().location ?? '';
        if (!location.startsWith(fake.issuer)) throw new Error(`start went to ${location}`);
        const { code, state } = fake.authorize(location, {
          sub: `sso-${email}`,
          email,
          email_verified: true,
          name: 'An Nguyễn SSO',
        });
        await route.fulfill({
          status: 302,
          headers: {
            location: `${BASE}/api/v1/auth/sso/callback?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`,
          },
        });
      });
      await p.goto(`${BASE}/${L}/login`);
      await p.fill('input[type=email]', email);
      await p.click('button[type=submit]');
      await p.locator('button.btn-primary', { hasText: /Fake IdP/ }).click();
      await p.waitForURL(/\/login\?mfa=/);
      return p;
    };

    const user = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    user.setDefaultTimeout(90_000);
    await step('new employee: SSO → account created → sets up authenticator app → lands on /me', async () => {
      const p = await signInWithSso(user);
      if (!p.url().includes('mfa=setup')) throw new Error(`expected setup, got ${p.url()}`);
      await p.screenshot({ path: path.join(shots, `sso-mfa-setup-${L}.png`) });
      await p.locator('button:text-matches("ứng dụng xác thực|authenticator app")').click();
      await p.waitForSelector('.qr img');
      secret = (await p.locator('.mono').first().innerText()).replace(/\s+/g, '');
      await p.fill('input[autocomplete="one-time-code"]', await generate({ secret }));
      await p.click('button[type=submit]');
      try {
        await p.waitForSelector('.codes', { timeout: 30_000 });
      } catch (e) {
        await p.screenshot({ path: '/tmp/sso-debug.png' });
        const note = await p.locator('.note.err, [role=alert]').allInnerTexts();
        throw new Error(`no recovery codes; page says: ${note.join(' | ')} ${(e as Error).message.slice(0, 80)}`);
      }
      await p.check('input.chk');
      await p.locator('button.btn-primary').last().click();
      await p.waitForURL(/\/me(\?|$)/);
      await p.locator('h1').waitFor();
      await p.screenshot({ path: path.join(shots, `sso-first-login-me-${L}.png`) });
      const via = psql(
        `select m.provisioned_by from memberships m join users u on u.id = m.user_id where u.email='${email}'`,
      );
      if (via !== 'sso_jit') throw new Error(`membership provisioned_by=${via}`);
      await p.request.post(`${BASE}/api/v1/auth/logout`, { headers: { origin: BASE } });
      await user.clearCookies();
    });

    await step('returning employee: SSO → authenticator code → /me', async () => {
      const p = await signInWithSso(user);
      if (!p.url().includes('mfa=1')) throw new Error(`expected verify, got ${p.url()}`);
      // The setup above used this period's code: wait for the next one (replay protection).
      const used = await generate({ secret });
      let code = used;
      for (let i = 0; i < 40 && code === used; i++) {
        await sleep(1000);
        code = await generate({ secret });
      }
      await p.fill('input[autocomplete="one-time-code"]', code);
      await p.screenshot({ path: path.join(shots, `sso-mfa-verify-${L}.png`) });
      await p.click('button[type=submit]');
      await p.waitForURL(/\/me(\?|$)/);
      const r = await p.request.get(`${BASE}/api/v1/me`);
      const j = await r.json();
      if (j.session?.authMethod !== 'sso') throw new Error(`authMethod ${j.session?.authMethod}`);
    });
    await user.close();

    await step('admin removes the connection', async () => {
      const id = psql(`select id from sso_connections where '${domain}' = any(allowed_domains) limit 1`);
      const r = await page.request.delete(`${BASE}/api/v1/org/sso/${id}`, { headers: { origin: BASE } });
      if (!r.ok()) throw new Error(`delete ${r.status()}`);
    });
    await owner.storageState({ path: ownerFile });
    await owner.close();
  } finally {
    await browser.close();
    await fake.close();
    psql(`delete from sso_domains where domain='${domain}'`);
    psql(`delete from sso_connections where '${domain}' = any(allowed_domains)`);
  }
}

main()
  .catch((e) => console.error(String(e?.message ?? e).slice(0, 500)))
  .finally(() => {
    const failed = results.filter((r) => !r.ok);
    console.log(`\n${results.length - failed.length}/${results.length} SSO steps passed`);
    process.exit(failed.length || results.length < 4 ? 1 : 0);
  });
