#!/usr/bin/env node
/**
 * UI smoke test against a running `next start` (seeded with `npm run seed:demo -w @pc/core`).
 * Signs in through the real flow (email code from the outbox + TOTP), then visits every page
 * in both locales, checks for 200 + no error boundary, and saves screenshots.
 *
 *   BASE=http://localhost:3100 DATABASE_URL=postgres://... node apps/web/scripts/smoke.mjs [--shots dir] [--only vi]
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const { generate } = require('otplib');

const BASE = process.env.BASE ?? 'http://localhost:3100';
/** Where signed-in browser states are kept (separate dirs keep parallel runs against other servers apart). */
const SESSION_DIR = process.env.SESSION_DIR ?? '/tmp';
const DB = process.env.DATABASE_URL ?? 'postgres://pc@127.0.0.1:54329/pc_webdev';
const SECRET = process.env.TOTP_SECRET ?? 'PCDEMOMINHANTOTPSECRETKEYABCDEFG';
const args = process.argv.slice(2);
const shotsDir = args.includes('--shots') ? args[args.indexOf('--shots') + 1] : null;
const only = args.includes('--only') ? args[args.indexOf('--only') + 1] : null;
const width = Number(process.env.WIDTH ?? 1440);

const psql = (q) => execFileSync('psql', [DB, '-Atc', q], { encoding: 'utf8' }).trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** New context signed in as `email`, reusing a saved session when still valid (email codes are rate limited). */
async function signedInContext(browser, email, opts) {
  const file = `${SESSION_DIR}/pc-smoke-${email.replace(/[^a-z0-9]/gi, '_')}.json`;
  if (existsSync(file)) {
    const ctx = await browser.newContext({ ...opts, storageState: file });
    const page = await ctx.newPage();
    const res = await page.goto(`${BASE}/api/v1/me`);
    const me = res?.ok() ? await res.json().catch(() => null) : null;
    // A token in its post-rotation grace window (privilege change) expires within a minute: sign in again instead.
    if (me?.session?.mfaPassed && Date.parse(me.session.expiresAt) > Date.now() + 10 * 60_000) {
      await ctx.storageState({ path: file }); // keeps a rotated cookie, if the call above rotated it
      return { ctx, page };
    }
    await ctx.close();
  }
  const ctx = await browser.newContext(opts);
  const page = await ctx.newPage();
  await login(page, email);
  await ctx.storageState({ path: file });
  return { ctx, page };
}

async function login(page, email, locale = 'vi') {
  await page.goto(`${BASE}/${locale}/login`);
  await page.fill('input[type=email]', email);
  const before = Date.now();
  await page.click('button[type=submit]');
  // Wait for the code step (passkey is skipped automatically when the account has none).
  await page.waitForSelector('input[autocomplete="one-time-code"]', { timeout: 20000 });
  let code = '';
  for (let i = 0; i < 20 && !code; i++) {
    code = psql(
      `select coalesce(meta->>'code', substring(subject from '^([0-9]{6})')) from outbox where "to"='${email}' and created_at > to_timestamp(${before / 1000 - 5}) order by created_at desc limit 1`,
    );
    if (!code) await sleep(300);
  }
  if (!code) throw new Error('no email code');
  await page.fill('input[autocomplete="one-time-code"]', code);
  await page.click('button[type=submit]');
  await page.waitForFunction(() => document.querySelector('input[autocomplete="one-time-code"]')?.value === '', null, {
    timeout: 15000,
  });
  const totp = await generate({ secret: SECRET });
  await page.fill('input[autocomplete="one-time-code"]', totp);
  await page.click('button[type=submit]');
  await page.waitForURL((u) => !u.pathname.endsWith('/login'), { timeout: 20000 });
}

async function visit(page, url, name, problems, opts = {}) {
  const res = await page.goto(`${BASE}${url}`, { waitUntil: opts.waitUntil ?? 'networkidle' });
  if (opts.settle) await sleep(opts.settle);
  const status = res?.status() ?? 0;
  const finalUrl = page.url().replace(BASE, '');
  // Visible copy only: skip code/mono blocks (raw JSON, identities) that legitimately contain dotted names.
  const text = await page.evaluate(() => {
    const clone = document.body.cloneNode(true);
    for (const el of clone.querySelectorAll('.code, .mono, script, style')) el.remove();
    // biome-ignore lint/performance/useDomNodeTextContent: innerText keeps block line breaks between words
    return clone.innerText;
  });
  const bad =
    /Something went wrong|Đã có lỗi|Application error|This page could not be found|Unhandled Runtime Error/i.test(text);
  const missingKey = text.match(
    /(?<![@\w.])(common|nav|machines|hosts|people|agents|backups|audit|settings|me|session|ops|overview|provision|templates|auth|invite|landing|errors|cmd)\.[a-z][a-zA-Z0-9_]*(?:\.[a-zA-Z0-9_]+)*\b/g,
  );
  // Wide tables scroll inside their own box; the page itself never scrolls sideways.
  const wide = await page.evaluate(() => {
    const limit = document.documentElement.clientWidth;
    if (document.documentElement.scrollWidth <= limit) return null;
    const scrolls = (e) => e && (getComputedStyle(e).overflowX !== 'visible' || scrolls(e.parentElement));
    const el = [...document.querySelectorAll('main *')].find(
      (e) => e.getBoundingClientRect().right > limit + 1 && !scrolls(e.parentElement),
    );
    return `${document.documentElement.scrollWidth}px: ${el?.outerHTML.slice(0, 160)}`;
  });
  const ok = status === 200 && !bad && !missingKey && !wide;
  if (!ok) problems.push({ url, status, finalUrl, bad, wide, missingKey: missingKey?.slice(0, 5) });
  console.log(
    `${ok ? 'OK ' : 'ERR'} ${status} ${url}${finalUrl !== url ? ` -> ${finalUrl}` : ''}${missingKey ? ` keys:${missingKey.slice(0, 3)}` : ''}`,
  );
  if (shotsDir && name) {
    await page.screenshot({ path: path.join(shotsDir, `${name}.png`), fullPage: true });
  }
  return { status, text };
}

const main = async () => {
  if (shotsDir) mkdirSync(shotsDir, { recursive: true });
  const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', headless: true });
  const problems = [];
  const locales = only ? [only] : ['vi', 'en'];
  try {
    // Public pages
    const pub = await browser.newContext({ viewport: { width, height: 900 }, locale: 'vi-VN' });
    const pp = await pub.newPage();
    for (const l of locales) {
      await visit(pp, `/${l}`, `landing-${l}`, problems);
      await visit(pp, `/${l}/signup`, `signup-${l}`, problems);
      await visit(pp, `/${l}/login`, `login-${l}`, problems);
      await visit(pp, `/${l}/docs`, `docs-${l}`, problems);
      await visit(pp, `/${l}/status`, `status-${l}`, problems);
    }
    await pub.close();

    // Owner / admin console
    const { ctx, page } = await signedInContext(browser, process.env.OWNER ?? 'minh@minhan.vn', {
      viewport: { width, height: 900 },
    });
    page.on('pageerror', (e) => problems.push({ url: page.url(), pageerror: String(e) }));
    const id = (q) => psql(q);
    const machine =
      id(`select id from machines where name='Máy của Lan' limit 1`) || id('select id from machines limit 1');
    const host = id('select id from hosts order by created_at limit 1');
    const person = id(`select id from users where email='lan@minhan.vn'`);
    const agent = id('select id from ai_agents order by created_at limit 1');
    for (const l of locales) {
      const pages = [
        [`/${l}/app`, `overview-${l}`],
        [`/${l}/app/machines`, `machines-${l}`],
        [`/${l}/app/machines?view=templates`, `templates-${l}`],
        [`/${l}/app/machines/${machine}`, `machine-${l}`],
        [`/${l}/app/machines/${machine}?tab=access`, `machine-access-${l}`],
        [`/${l}/app/machines/${machine}?tab=backups`, null],
        [`/${l}/app/machines/${machine}?tab=activity`, null],
        [`/${l}/app/machines/${machine}?tab=settings`, `machine-settings-${l}`],
        [`/${l}/app/hosts`, `hosts-${l}`],
        [`/${l}/app/hosts/${host}`, `host-${l}`],
        [`/${l}/app/hosts/${host}?tab=machines`, null],
        [`/${l}/app/hosts/${host}?tab=incident`, null],
        [`/${l}/app/hosts/${host}?tab=activity`, null],
        [`/${l}/app/hosts/${host}?tab=settings`, null],
        [`/${l}/app/people`, `people-${l}`],
        [`/${l}/app/people?view=groups`, null],
        [`/${l}/app/people?view=roles`, null],
        [`/${l}/app/people/${person}`, `person-${l}`],
        [`/${l}/app/people/${person}?tab=activity`, null],
        [`/${l}/app/agents`, `agents-${l}`],
        [`/${l}/app/agents/${agent}`, `agent-${l}`],
        [`/${l}/app/agents/${agent}?tab=perms`, `agent-perms-${l}`],
        [`/${l}/app/agents/${agent}?tab=conn`, null],
        [`/${l}/app/agents/${agent}?tab=log`, null],
        [`/${l}/app/backups`, `backups-${l}`],
        [`/${l}/app/audit`, `audit-${l}`],
        [`/${l}/app/settings`, `settings-${l}`],
        [`/${l}/app/settings/security`, `settings-security-${l}`],
        [`/${l}/app/settings/session`, null],
        [`/${l}/app/settings/remote`, null],
        [`/${l}/app/settings/ai`, null],
        [`/${l}/app/settings/billing`, `billing-${l}`],
        [`/${l}/me`, `me-owner-${l}`],
      ];
      for (const [u, n] of pages) await visit(page, u, n, problems);
      await visit(page, `/${l}/session/${machine}`, `session-${l}`, problems, { waitUntil: 'load', settle: 4000 });
    }
    await ctx.close();

    // Employee portal
    const { ctx: emp, page: ep } = await signedInContext(browser, 'lan@minhan.vn', {
      viewport: { width, height: 900 },
    });
    for (const l of locales) {
      await visit(ep, `/${l}/me`, `me-${l}`, problems);
      const r = await visit(ep, `/${l}/app`, null, []);
      if (!ep.url().endsWith(`/${l}/me`))
        problems.push({ url: `/${l}/app`, note: 'member not redirected to /me', final: ep.url() });
      void r;
    }
    await emp.close();

    // Operator
    const { ctx: op, page: opp } = await signedInContext(browser, 'ops@privatecompute.example', {
      viewport: { width, height: 900 },
    });
    for (const l of locales) await visit(opp, `/${l}/ops`, `ops-${l}`, problems);
    await op.close();
  } finally {
    await browser.close();
  }
  console.log(
    problems.length ? `\nPROBLEMS (${problems.length}):\n${JSON.stringify(problems, null, 2)}` : '\nAll pages OK',
  );
  process.exit(problems.length ? 1 : 0);
};

main().catch((e) => {
  console.error(e);
  process.exit(2);
});
