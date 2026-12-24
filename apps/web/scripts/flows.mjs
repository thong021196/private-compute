#!/usr/bin/env node
/**
 * Interactive UI flows against a running stack (web + gateway + mock host agent), seeded demo data.
 * Exercises: ⌘K, connect-server wizard with a real registration code, provision wizard until the job
 * finishes, bulk power + Undo, consent request → accept → live, invite modal, stop-all/resume-all,
 * full signup with TOTP; restore a file and a whole machine (as a copy) from a real mock backup, spending cap,
 * AI live view (embedded viewer; error state without guacd), installable app (manifest + install steps).
 * Screenshots go to --shots.
 *
 *   BASE=http://localhost:3100 GATEWAY=http://localhost:4100 DATABASE_URL=... node apps/web/scripts/flows.mjs --shots docs/screenshots
 */
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const { generate } = require('otplib');

const BASE = process.env.BASE ?? 'http://localhost:3100';
/** Where signed-in browser states are kept (separate dirs keep parallel runs against other servers apart). */
const SESSION_DIR = process.env.SESSION_DIR ?? '/tmp';
const GATEWAY = process.env.GATEWAY ?? 'http://localhost:4100';
const DB = process.env.DATABASE_URL ?? 'postgres://pc@127.0.0.1:54329/pc_webdev';
const SECRET = 'PCDEMOMINHANTOTPSECRETKEYABCDEFG';
const L = process.env.LOCALE ?? 'vi';
const args = process.argv.slice(2);
const shots = args.includes('--shots') ? args[args.indexOf('--shots') + 1] : '/tmp/pc-flows';
mkdirSync(shots, { recursive: true });
const repo = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../../..');
const psql = (q) => execFileSync('psql', [DB, '-Atc', q], { encoding: 'utf8' }).trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const shot = (page, name) => page.screenshot({ path: path.join(shots, `${name}.png`) });
const results = [];
const step = async (name, fn) => {
  const t0 = Date.now();
  try {
    await fn();
    results.push({ name, ok: true, ms: Date.now() - t0 });
    console.log(`PASS ${name} (${Date.now() - t0} ms)`);
  } catch (e) {
    results.push({ name, ok: false, error: String(e?.message ?? e).slice(0, 300) });
    console.log(`FAIL ${name}: ${String(e?.message ?? e).slice(0, 300)}`);
  }
};

async function codeFor(email, since) {
  for (let i = 0; i < 30; i++) {
    const c = psql(
      `select coalesce(meta->>'code', substring(subject from '^([0-9]{6})')) from outbox where "to"='${email}' and created_at > to_timestamp(${since / 1000 - 5}) order by created_at desc limit 1`,
    );
    if (c) return c;
    await sleep(300);
  }
  throw new Error(`no code for ${email}`);
}

async function signedIn(browser, email) {
  const file = `${SESSION_DIR}/pc-smoke-${email.replace(/[^a-z0-9]/gi, '_')}.json`;
  const opts = { viewport: { width: 1440, height: 900 } };
  if (existsSync(file)) {
    const ctx = await browser.newContext({ ...opts, storageState: file });
    const page = await ctx.newPage();
    const r = await page.goto(`${BASE}/api/v1/me`);
    const me = r?.ok() ? await r.json().catch(() => null) : null;
    // A token in its post-rotation grace window (privilege change) expires within a minute: sign in again instead.
    if (me?.session?.mfaPassed && Date.parse(me.session.expiresAt) > Date.now() + 10 * 60_000) {
      await ctx.storageState({ path: file }); // keeps a rotated cookie, if the call above rotated it
      return { ctx, page };
    }
    await ctx.close();
  }
  const ctx = await browser.newContext(opts);
  const page = await ctx.newPage();
  await page.goto(`${BASE}/${L}/login`);
  await page.fill('input[type=email]', email);
  const t0 = Date.now();
  await page.click('button[type=submit]');
  await page.waitForSelector('input[autocomplete="one-time-code"]');
  await page.fill('input[autocomplete="one-time-code"]', await codeFor(email, t0));
  await page.click('button[type=submit]');
  await page.waitForFunction(() => document.querySelector('input[autocomplete="one-time-code"]')?.value === '');
  await page.fill('input[autocomplete="one-time-code"]', await generate({ secret: SECRET }));
  await page.click('button[type=submit]');
  await page.waitForURL((u) => !u.pathname.endsWith('/login'));
  await ctx.storageState({ path: file });
  return { ctx, page };
}

const procs = [];
const main = async () => {
  const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', headless: true });
  const { page, ctx: ownerCtx } = await signedIn(browser, 'minh@minhan.vn');
  page.on('pageerror', (e) => console.log('pageerror', String(e).slice(0, 200)));
  let newHostId = null;
  /** Data dir of the mock hypervisor started by the connect-server flow (VM sandboxes + backup snapshots). */
  let mockDir = null;

  await step('command palette (Ctrl+K) finds a machine by unaccented name', async () => {
    await page.goto(`${BASE}/${L}/app`);
    await page.keyboard.press('Control+k');
    await page.waitForSelector('[role="dialog"] input[role="combobox"]');
    await page.keyboard.type('may cua lan');
    await page.waitForSelector('[role="option"]:has-text("Máy của Lan")', { timeout: 8000 });
    await shot(page, `flow-cmdk-${L}`);
    await page.keyboard.press('ArrowDown');
    // Select the object result explicitly and open it with Enter.
    const opts = await page.locator('[role="option"]').allInnerTexts();
    const idx = opts.findIndex((x) => x.includes('Máy của Lan'));
    await page.keyboard.press('ArrowUp');
    for (let i = 0; i < idx; i++) await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Enter');
    await page.waitForURL(/\/app\/machines\/mch_/);
    await page.keyboard.press('Control+k');
    await page.keyboard.press('Escape');
    if (await page.locator('[role="dialog"]').count()) throw new Error('palette did not close on Esc');
  });

  await step('connect-server wizard: real code → pc-host register → auto-advance → name', async () => {
    await page.goto(`${BASE}/${L}/app/hosts?connect=1`);
    await page.waitForSelector('[role="dialog"]');
    await page.locator('[role="radio"]').nth(1).click(); // Linux / Proxmox
    await page.click('[role="dialog"] .m-f .btn-primary');
    const codeBox = page.locator('[role="dialog"] .code');
    await codeBox.waitFor();
    const cmd = await codeBox.innerText();
    const code = cmd.match(/PCR-[A-Z0-9-]+/)?.[0];
    if (!code) throw new Error(`no code in: ${cmd}`);
    await shot(page, `flow-connect-code-${L}`);
    const dir = mkdtempSync(path.join(os.tmpdir(), 'pc-host-'));
    mockDir = path.join(dir, 'mock');
    const env = { ...process.env, PC_HOST_CONFIG: path.join(dir, 'host.json') };
    const cli = path.join(repo, 'apps/host-agent/dist/cli.js');
    execFileSync(
      'node',
      // A fresh mock data dir per run: the mock hypervisor keeps its VMs on disk and would fill up across runs.
      [
        cli,
        'register',
        '--server',
        GATEWAY,
        '--code',
        code,
        '--platform',
        'mock',
        '--name',
        'Máy chủ thử nghiệm',
        '--data-dir',
        path.join(dir, 'mock'),
      ],
      { env, stdio: 'pipe' },
    );
    const run = spawn('node', [cli, 'run', '--data-dir', path.join(dir, 'mock')], {
      env,
      stdio: 'ignore',
      detached: false,
    });
    procs.push(run);
    await page.waitForSelector('[role="dialog"] .check-li', { timeout: 20000 });
    await shot(page, `flow-connect-check-${L}`);
    await page.click('[role="dialog"] .m-f .btn-primary');
    await page.fill('[role="dialog"] input >> nth=1', 'Phòng máy tầng 4');
    await page.click('[role="dialog"] .m-f .btn-primary');
    await page.waitForURL(/\/app\/hosts\/hst_/, { timeout: 15000 });
    newHostId = page.url().match(/hst_[a-z0-9]+/)?.[0];
    // Wait until the host reports online.
    for (let i = 0; i < 40; i++) {
      if (psql(`select status from hosts where id='${newHostId}'`) === 'online') break;
      await sleep(500);
    }
    await page.reload();
    await shot(page, `flow-host-new-${L}`);
  });

  await step('provision wizard: one person → template → host fit → person → review → job completes', async () => {
    if (!newHostId) throw new Error('no host');
    await page.goto(`${BASE}/${L}/app/machines?new=1&host=${newHostId}`);
    await page.waitForSelector('[role="dialog"] [role="radio"]');
    const next = page.locator('[role="dialog"] .m-f .btn-primary');
    await next.click(); // who = one person
    await page.waitForSelector('[role="dialog"] [role="radio"]:has-text("Windows")');
    await next.click(); // template
    await page.waitForSelector('[role="dialog"] .badge.b-green');
    await shot(page, `flow-provision-host-${L}`);
    await next.click(); // host
    await page.fill('[role="dialog"] input[role="combobox"]', 'Vu Nam');
    await page.waitForSelector('[role="dialog"] [role="option"]:has-text("Vũ Nam")');
    await page.locator('[role="dialog"] [role="option"]:has-text("Vũ Nam")').dispatchEvent('mousedown');
    await next.click(); // person
    await shot(page, `flow-provision-review-${L}`);
    await next.click(); // create
    await page.waitForSelector('[role="dialog"] .check-li');
    await sleep(1500);
    await shot(page, `flow-provision-progress-${L}`);
    await page.waitForSelector('[role="dialog"] .note:not(.err) >> text=/sẵn sàng|Ready/', { timeout: 60000 });
    await shot(page, `flow-provision-done-${L}`);
    await next.click();
    await page.waitForSelector('.toast');
  });

  await step('bulk start/stop with Undo toast', async () => {
    await page.goto(`${BASE}/${L}/app/machines?kind=employee`);
    const rows = page.locator('tbody tr');
    await rows.nth(0).locator('input[type=checkbox]').check();
    await rows.nth(1).locator('input[type=checkbox]').check();
    await page.waitForSelector('.bulk');
    await shot(page, `flow-bulk-${L}`);
    await page.locator('.bulk button').nth(1).click(); // stop
    const undoBtn = page.locator('.toast button', { hasText: /Hoàn tác|Undo/ });
    await undoBtn.waitFor();
    await shot(page, `flow-undo-toast-${L}`);
    await undoBtn.click();
    await page.locator('.toast', { hasText: /Đã hoàn tác|Undone/ }).waitFor({ timeout: 10000 });
  });

  await step('consent: admin asks → employee accepts on /me → admin sees live', async () => {
    const mid = psql(`select id from machines where name='Máy của Lan' limit 1`);
    await page.goto(`${BASE}/${L}/app/machines/${mid}?tab=access`);
    await page.fill('input[placeholder]', 'Hỗ trợ lỗi máy in');
    await page.locator('.card-b button:text-matches("Xin xem màn hình|Ask to view")').click();
    await page.waitForSelector('.note.info');
    await shot(page, `flow-consent-pending-${L}`);
    const lan = await signedIn(browser, 'lan@minhan.vn');
    await lan.page.goto(`${BASE}/${L}/me`);
    await lan.page.waitForSelector('[role="alertdialog"]');
    await shot(lan.page, `flow-consent-prompt-${L}`);
    await lan.page.locator('[role="alertdialog"] .btn-primary').click();
    await lan.page.waitForSelector('.toast');
    await page.waitForSelector('.note.warn', { timeout: 15000 });
    await shot(page, `flow-consent-live-${L}`);
    await page.locator('.card-b button:text-matches("Kết thúc|End")').click();
    await page.waitForSelector('.card-b button:text-matches("Xin xem màn hình|Ask to view")');
    await lan.ctx.close();
  });

  await step('invite modal with several emails', async () => {
    await page.goto(`${BASE}/${L}/app/people?invite=1`);
    await page.waitForSelector('[role="dialog"] textarea');
    const n = Date.now() % 100000;
    await page.fill('[role="dialog"] textarea', `tuan${n}@minhan.vn\nlinh${n}@minhan.vn, bad-email`);
    await shot(page, `flow-invite-${L}`);
    await page.fill('[role="dialog"] textarea', `tuan${n}@minhan.vn\nlinh${n}@minhan.vn`);
    await page.click('[role="dialog"] .m-f .btn-primary');
    await page.waitForSelector('.toast');
  });

  await step('emergency stop all AI agents → banner → resume all', async () => {
    await page.goto(`${BASE}/${L}/app/agents?stopall=1`);
    await page.waitForSelector('[role="alertdialog"]');
    await page.click('[role="alertdialog"] .btn-danger');
    const banner = page.locator('div[role="status"]', {
      hasText: /Tất cả AI agent đang dừng|All AI agents are stopped/,
    });
    await banner.waitFor({ timeout: 15000 });
    await shot(page, `flow-stopall-${L}`);
    await banner.locator('.btn').click();
    await page.locator('.toast', { hasText: /bật lại|back on/ }).waitFor({ timeout: 10000 });
  });

  await step('signup: email code → TOTP QR → recovery codes → organization', async () => {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const p = await ctx.newPage();
    const email = `owner${Date.now() % 1e7}@newco.vn`;
    await p.goto(`${BASE}/${L}/signup`);
    await p.fill('input[type=email]', email);
    await p.fill('input[autocomplete=name]', 'Phan Anh');
    const t0 = Date.now();
    await p.click('button[type=submit]');
    await p.waitForSelector('input[autocomplete="one-time-code"]');
    await p.fill('input[autocomplete="one-time-code"]', await codeFor(email, t0));
    await p.click('button[type=submit]');
    await p.locator('button:text-matches("ứng dụng xác thực|authenticator app")').click();
    await p.waitForSelector('.qr img');
    await shot(p, `flow-signup-totp-${L}`);
    const secret = (await p.locator('.mono').first().innerText()).replace(/\s+/g, '');
    await p.fill('input[autocomplete="one-time-code"]', await generate({ secret }));
    await p.click('button[type=submit]');
    await p.waitForSelector('.codes');
    await shot(p, `flow-signup-codes-${L}`);
    await p.check('input.chk');
    await p.locator('button.btn-primary').last().click();
    await p.fill('input[required] >> nth=0', `Công ty Tân Phát ${Date.now() % 1e5}`);
    await p.click('button[type=submit]');
    await p.waitForSelector('a[href*="/app/hosts?connect=1"]', { timeout: 15000 });
    await shot(p, `flow-signup-done-${L}`);
    await p.goto(`${BASE}/${L}/app`);
    await p.waitForSelector('h1');
    await shot(p, `flow-new-org-overview-${L}`);
    await ctx.close();
  });

  await step('offboard wizard (4 steps) then Undo reactivates', async () => {
    const uid = psql(`select id from users where email='nam@minhan.vn'`);
    await page.goto(`${BASE}/${L}/app/people/${uid}`);
    await page.locator('.oh .btn-danger-ghost').click();
    const next = page.locator('[role="dialog"] .m-f button').last();
    await next.click(); // lock
    await page.locator('[role="dialog"] [role="radio"]').nth(1).click(); // keep & shut down
    await next.click();
    await shot(page, `flow-offboard-agents-${L}`);
    const pause = page.locator('[role="dialog"] input.chk');
    if (await pause.count()) await pause.check();
    await next.click();
    await shot(page, `flow-offboard-confirm-${L}`);
    await next.click(); // offboard
    const undo = page.locator('.toast button', { hasText: /Hoàn tác|Undo/ });
    await undo.waitFor();
    if (psql(`select status from memberships where user_id='${uid}'`) !== 'suspended') throw new Error('not suspended');
    await undo.click();
    for (let i = 0; i < 20 && psql(`select status from memberships where user_id='${uid}'`) !== 'active'; i++)
      await sleep(300);
    if (psql(`select status from memberships where user_id='${uid}'`) !== 'active') throw new Error('not reactivated');
  });

  let newAgentId = null;
  await step('add AI agent wizard (connect only) shows the token once; rotate + scopes save', async () => {
    await page.goto(`${BASE}/${L}/app/agents?new=1`);
    await page.waitForSelector('[role="dialog"]');
    await page.fill('[role="dialog"] input[data-autofocus]', `Trợ lý Nhân sự ${Date.now() % 1000}`);
    const next = page.locator('[role="dialog"] .m-f .btn-primary');
    await next.click();
    await page.locator('[role="dialog"] [role="radio"]').nth(1).click(); // connect only
    await next.click();
    await page.fill('[role="dialog"] input.mono >> nth=0', 'D:\\NhanSu');
    await next.click(); // create
    await page.waitForSelector('[role="dialog"] .code');
    const cfg = await page.locator('[role="dialog"] .code').innerText();
    if (!/pc_live_/.test(cfg)) throw new Error('token not shown');
    await shot(page, `flow-agent-token-${L}`);
    await next.click();
    newAgentId = psql(`select id from ai_agents order by created_at desc limit 1`);
    await page.goto(`${BASE}/${L}/app/agents/${newAgentId}?tab=conn`);
    await page.locator('.card-f .btn-secondary').click();
    await page.waitForSelector('[role="dialog"] .code');
    await shot(page, `flow-agent-rotate-${L}`);
    await page.keyboard.press('Escape');
    await page.goto(`${BASE}/${L}/app/agents/${newAgentId}?tab=perms`);
    await page.fill('form.li input.mono', '*.minhan.vn');
    await page.locator('form.li button[type=submit]').click();
    await page
      .locator('label.set', { hasText: /Chạy lệnh|Run commands/ })
      .locator('input')
      .check();
    await page.locator('main .btn-primary', { hasText: /Lưu quyền|Save permissions/ }).click();
    await page.locator('.toast').waitFor();
    const scopes = psql(`select scopes::text from ai_agents where id='${newAgentId}'`);
    if (!scopes.includes('minhan.vn') || !scopes.includes('"shell": true'))
      throw new Error(`scopes not saved: ${scopes}`);
  });

  await step('policy toggle saves (Settings › Sessions)', async () => {
    await page.goto(`${BASE}/${L}/app/settings/session`);
    const sw = page.locator('#pol-session-print');
    const before = await sw.isChecked();
    await sw.click();
    await page.locator('section.card').first().locator('.card-f .btn-primary').click();
    await page.locator('.toast').waitFor();
    const v = psql(`select settings->'session'->>'print' from orgs where slug='minh-an'`);
    if (String(!before) !== v) throw new Error(`print=${v}`);
    await sw.click();
    await page.locator('section.card').first().locator('.card-f .btn-primary').click();
  });

  await step('audit CSV export link downloads', async () => {
    const r = await page.request.get(`${BASE}/api/v1/audit/export.csv`);
    if (r.status() !== 200 || !(await r.text()).includes(',')) throw new Error(`csv ${r.status()}`);
  });

  await step('employee: add office PC wizard + attach AI wizard + session viewer states', async () => {
    const lan = await signedIn(browser, 'lan@minhan.vn');
    const p = lan.page;
    await p.goto(`${BASE}/${L}/me`);
    await p.locator('.ph .btn-secondary').click();
    const code = (await p.locator('.pc-code').innerText()).trim();
    if (!/^PCR-/.test(code)) throw new Error(`code=${code}`);
    await shot(p, `flow-me-addpc-${L}`);
    // What the Windows installer does: register with the code, then run.
    const cfg = path.join(os.tmpdir(), `pc-e2e-host-pc-${L}-${process.pid}.json`);
    const cli = fileURLToPath(new URL('../../host-agent/dist/cli.js', import.meta.url));
    const name = `OFFICE-${L}-${Date.now() % 10000}`.toUpperCase();
    execFileSync('node', [
      cli,
      'register',
      ...['--server', GATEWAY, '--code', code, '--platform', 'pc', '--name', name, '--config', cfg],
    ]);
    const pcAgent = spawn('node', [cli, 'run', '--config', cfg], { stdio: 'ignore' });
    try {
      await p.locator('[role="dialog"] .note', { hasText: name }).waitFor();
      await p.locator('[role="dialog"] .m-f .btn-primary').click();
      await p.getByText(name).first().waitFor();
    } finally {
      pcAgent.kill();
    }
    // Attach AI to Lan's own computer (if not attached yet)
    await p.goto(`${BASE}/${L}/me`);
    const attach = p.locator('button', { hasText: /Gắn AI vào máy này|Attach AI to this computer/ }).first();
    if (await attach.count()) {
      await attach.click();
      const n2 = p.locator('[role="dialog"] .m-f .btn-primary');
      await n2.click();
      await n2.click();
      await n2.click(); // attach
      await p.waitForSelector('[role="dialog"] .code');
      await shot(p, `flow-me-attach-${L}`);
      await n2.click();
    }
    const mine = psql(
      `select m.id from machines m join users u on u.id=m.owner_user_id where u.email='lan@minhan.vn' and m.kind='employee' limit 1`,
    );
    await p.goto(`${BASE}/${L}/session/${mine}`);
    await p.waitForSelector('.tb');
    await sleep(5000);
    await shot(p, `flow-session-${L}`);
    await lan.ctx.close();
  });

  await step('passkey signup + passkey login (virtual authenticator)', async () => {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const p = await ctx.newPage();
    const cdp = await ctx.newCDPSession(p);
    await cdp.send('WebAuthn.enable');
    await cdp.send('WebAuthn.addVirtualAuthenticator', {
      options: {
        protocol: 'ctap2',
        transport: 'internal',
        hasResidentKey: true,
        hasUserVerification: true,
        isUserVerified: true,
        automaticPresenceSimulation: true,
      },
    });
    const email = `pk${Date.now() % 1e7}@newco.vn`;
    await p.goto(`${BASE}/${L}/signup`);
    await p.fill('input[type=email]', email);
    await p.fill('input[autocomplete=name]', 'Lý Passkey');
    const t0 = Date.now();
    await p.click('button[type=submit]');
    await p.waitForSelector('input[autocomplete="one-time-code"]');
    await p.fill('input[autocomplete="one-time-code"]', await codeFor(email, t0));
    await p.click('button[type=submit]');
    await p.locator('button.btn-primary', { hasText: /passkey/i }).click();
    await p.waitForSelector('.codes', { timeout: 20000 });
    await p.check('input.chk');
    await p.locator('button.btn-primary').last().click();
    await p.fill('input[required] >> nth=0', `Passkey Co ${Date.now() % 1e5}`);
    await p.click('button[type=submit]');
    await p.waitForSelector('a[href*="/app/hosts?connect=1"]', { timeout: 15000 });
    // Sign out, then sign back in with the passkey only.
    await p.request.post(`${BASE}/api/v1/auth/logout`, { headers: { origin: BASE } });
    await ctx.clearCookies();
    await p.goto(`${BASE}/${L}/login`);
    await p.fill('input[type=email]', email);
    await p.click('button[type=submit]');
    await p.waitForURL(/\/app/, { timeout: 20000 });
    await shot(p, `flow-passkey-login-${L}`);
    await ctx.close();
  });

  await step('account: /me shows recovery codes + devices; admin signs the employee out everywhere', async () => {
    const lan = await signedIn(browser, 'lan@minhan.vn');
    await lan.page.goto(`${BASE}/${L}/me#account`);
    await lan.page.locator('#account dt', { hasText: /Mã khôi phục|Recovery codes/ }).waitFor();
    await lan.page.locator('#account dt', { hasText: /Đang đăng nhập trên|Signed in on/ }).waitFor();
    await lan.page.locator('#account').scrollIntoViewIfNeeded();
    await shot(lan.page, `flow-me-account-${L}`);
    const lanId = psql(`select id from users where email='lan@minhan.vn'`);
    await page.goto(`${BASE}/${L}/app/people/${lanId}`);
    const card = page.locator('section[aria-labelledby="ps-h"]');
    await card.waitFor();
    if ((await card.locator('.li').count()) < 1) throw new Error('no devices listed');
    await shot(page, `flow-person-devices-${L}`);
    await card.locator('button', { hasText: /Đăng xuất mọi nơi|Sign out everywhere/ }).click();
    await page.locator('[role="alertdialog"] .btn-danger').click();
    await page.waitForSelector('.toast');
    const r = await lan.page.request.get(`${BASE}/api/v1/me`);
    if (r.status() !== 401) throw new Error(`employee still signed in (${r.status()})`);
    await lan.ctx.close();
    execFileSync('rm', ['-f', `${SESSION_DIR}/pc-smoke-lan_minhan_vn.json`]);
  });

  await step('reset sign-in (lost phone) removes the member’s factors', async () => {
    const uid = psql(`select id from users where email='thu@minhan.vn'`);
    await page.goto(`${BASE}/${L}/app/people/${uid}`);
    const card = page.locator('section[aria-labelledby="ps-h"]');
    await card.locator('button', { hasText: /Đặt lại đăng nhập|Reset sign-in/ }).click();
    const dlg = page.locator('[role="alertdialog"]');
    if ((await dlg.locator('li').count()) !== 3) throw new Error('consequences not listed');
    await shot(page, `flow-reset-login-${L}`);
    await dlg.locator('.btn-danger').click();
    await page.waitForSelector('.toast');
    for (let i = 0; i < 20 && psql(`select count(*) from totp_secrets where user_id='${uid}'`) !== '0'; i++)
      await sleep(250);
    if (psql(`select count(*) from totp_secrets where user_id='${uid}'`) !== '0') throw new Error('totp not removed');
  });

  await step('transfer ownership to an admin, then back', async () => {
    const org = psql(
      `select org_id from memberships m join users u on u.id=m.user_id where u.email='minh@minhan.vn' limit 1`,
    );
    const roleOf = (email) =>
      psql(
        `select m.role from memberships m join users u on u.id=m.user_id where u.email='${email}' and m.org_id='${org}'`,
      );
    const transfer = async (p, query, name) => {
      await p.goto(`${BASE}/${L}/app/settings#danger`);
      await p.locator('section[aria-labelledby="to-h"] button').click();
      const dlg = p.locator('[role="dialog"]');
      await dlg.locator('input[role="combobox"]').fill(query);
      // Wait for the debounced search to show the intended person before picking.
      await dlg.locator('[role="option"]', { hasText: name }).first().click();
      await dlg.locator('.m-f .btn-primary').click();
      await shot(p, `flow-transfer-confirm-${L}`);
      await dlg.locator('.m-f .btn-danger').click();
      await p.waitForLoadState('load');
    };
    const before = psql(`select user_id, role from memberships where org_id='${org}' order by user_id`);
    try {
      await transfer(page, 'hoang', 'Lê Hoàng');
      for (let i = 0; i < 20 && roleOf('hoang@minhan.vn') !== 'owner'; i++) await sleep(250);
      if (roleOf('hoang@minhan.vn') !== 'owner' || roleOf('minh@minhan.vn') !== 'admin')
        throw new Error('ownership not transferred');
      const hoang = await signedIn(browser, 'hoang@minhan.vn');
      await transfer(hoang.page, 'minh', 'Nguyễn Minh');
      for (let i = 0; i < 20 && roleOf('minh@minhan.vn') !== 'owner'; i++) await sleep(250);
      await hoang.ctx.close();
      if (roleOf('minh@minhan.vn') !== 'owner' || roleOf('hoang@minhan.vn') !== 'admin')
        throw new Error('ownership not transferred back');
    } finally {
      // Safety net for the shared demo data: restore every role exactly as it was if a step above failed midway.
      if (psql(`select user_id, role from memberships where org_id='${org}' order by user_id`) !== before) {
        for (const line of before.split('\n')) {
          const [uid, role] = line.split('|');
          psql(`update memberships set role='${role}' where org_id='${org}' and user_id='${uid}'`);
        }
      }
    }
  });

  await step(
    'SSO settings: connect OIDC wizard, failed check explained, turn on, DNS record, SCIM token once',
    async () => {
      const domain = 'pc-sso-test.vn';
      // Leftovers of an interrupted earlier run (dev DB only).
      psql(`delete from sso_domains where domain='${domain}'`);
      psql(`delete from sso_connections where '${domain}' = any(allowed_domains)`);
      await page.goto(`${BASE}/${L}/app/settings/security`);
      await page.locator('section[aria-labelledby="sso-h"] button[aria-label*="OIDC"]').click();
      const dlg = page.locator('[role="dialog"]');
      await dlg.locator('code', { hasText: '/api/v1/auth/sso/callback' }).waitFor();
      await shot(page, `flow-sso-register-${L}`);
      await dlg.locator('.m-f .btn-primary').click();
      await dlg.locator('input.input:not(.mono)').first().fill('Okta Test');
      await dlg.locator('input[type=url]').fill('https://idp.pc-sso-test.invalid');
      await dlg.locator('input.mono:not([type=url]):not([type=password])').first().fill('pc-client-123');
      await dlg.locator('input[type=password]').fill('pc-secret-456');
      await dlg.locator('textarea').fill(domain);
      await shot(page, `flow-sso-details-${L}`);
      await dlg.locator('.m-f .btn-primary').click();
      await dlg.locator('.note.err').waitFor({ timeout: 20000 });
      await shot(page, `flow-sso-check-failed-${L}`);
      await page.keyboard.press('Escape');
      const card = page.locator('section[aria-labelledby="sso-h"]');
      const row = card.locator('.li', { hasText: 'pc-sso-test.vn' });
      await row.locator('button', { hasText: /^(Bật|Turn on)$/ }).click();
      await row
        .locator('.badge', { hasText: /Đang bật|On/ })
        .first()
        .waitFor();
      // Domain badge → DNS step with the TXT record; "Check now" explains that the record isn't there yet.
      await row.locator('button.badge', { hasText: domain }).click();
      await dlg.locator('code', { hasText: `_pc-verification.${domain}` }).waitFor();
      await dlg.locator('button', { hasText: /Kiểm tra ngay|Check now/ }).click();
      await dlg.locator('[role="alert"]').waitFor();
      await shot(page, `flow-sso-dns-${L}`);
      await dlg.locator('.m-f .btn-primary').click();
      // SCIM: on → token shown once → new token → off.
      const scimCard = page.locator('section[aria-labelledby="scim-h"]');
      await scimCard.locator('button', { hasText: /^(Bật|Turn on)$/ }).click();
      const tok = page.locator('.scim-token');
      await tok.waitFor();
      const t1 = await tok.innerText();
      if (!t1.startsWith('pc_scim_')) throw new Error(`unexpected token ${t1.slice(0, 12)}`);
      await shot(page, `flow-scim-token-${L}`);
      await page.locator('[role="dialog"] .m-f .btn-primary').click();
      await scimCard.locator('button', { hasText: /Tạo token mới|New token/ }).click();
      await page.locator('[role="alertdialog"] .btn-danger').click();
      await tok.waitFor();
      if ((await tok.innerText()) === t1) throw new Error('token not rotated');
      await page.locator('[role="dialog"] .m-f .btn-primary').click();
      await scimCard.locator('button', { hasText: /^(Tắt|Turn off)$/ }).click();
      await page.locator('[role="alertdialog"] .btn-danger').click();
      await scimCard.locator('.badge', { hasText: /Đang tắt|Off/ }).waitFor();

      // Sign-in page: the domain is discovered → "Continue with …" → provider unreachable → clear error on /login.
      const anon = await browser.newContext({ viewport: { width: 1280, height: 900 } });
      const a = await anon.newPage();
      await a.goto(`${BASE}/${L}/login`);
      await a.fill('input[type=email]', `an@${domain}`);
      await a.click('button[type=submit]');
      const go = a.locator('button.btn-primary', { hasText: /Tiếp tục với|Continue with/ });
      await go.waitFor();
      await shot(a, `flow-sso-login-found-${L}`);
      await go.click();
      await a.waitForURL(/sso_error=/, { timeout: 20000 });
      await a.locator('.note.err').waitFor();
      await shot(a, `flow-sso-login-error-${L}`);
      // "Continue with Google" for a company without Google sign-in says so and falls back to the email code.
      await a.goto(`${BASE}/${L}/login`);
      await a.fill('input[type=email]', 'thu@minhan.vn');
      await a.locator('button', { hasText: /Google/ }).click();
      await a.locator('.note.err', { hasText: /Google/ }).waitFor();
      // Signup with a claimed domain offers to join the company instead.
      await a.goto(`${BASE}/${L}/signup`);
      await a.fill('input[type=email]', `new@${domain}`);
      await a.fill('input[autocomplete=name]', 'Người Mới');
      await a.click('button[type=submit]');
      await a.locator('.note', { hasText: /Private Compute/ }).waitFor();
      await shot(a, `flow-sso-signup-exists-${L}`);
      // "Continue with Google" on signup for a company without it explains the next step.
      await a.goto(`${BASE}/${L}/signup`);
      await a.fill('input[type=email]', `owner@newco-${Date.now() % 1e5}.vn`);
      await a.locator('button', { hasText: /Google/ }).click();
      await a.locator('.note.err', { hasText: /Google/ }).waitFor();
      await shot(a, `flow-signup-google-${L}`);
      await anon.close();

      // Remove the connection (also keeps the shared demo clean).
      await page.goto(`${BASE}/${L}/app/settings/security`);
      await page
        .locator('section[aria-labelledby="sso-h"] .li', { hasText: domain })
        .locator('.btn-danger-ghost')
        .click();
      await page.locator('[role="alertdialog"] .btn-danger').click();
      await page.waitForSelector('.toast');
      for (
        let i = 0;
        i < 20 && psql(`select count(*) from sso_connections where '${domain}' = any(allowed_domains)`) !== '0';
        i++
      )
        await sleep(250);
      if (psql(`select count(*) from sso_connections where '${domain}' = any(allowed_domains)`) !== '0')
        throw new Error('connection not removed');
    },
  );

  await step('office networks: list keeps new lines, "add my current network", saves', async () => {
    await page.goto(`${BASE}/${L}/app/settings/session`);
    const sel = page.locator('#pol-session-from');
    const before = await sel.inputValue();
    await sel.selectOption('office');
    const ta = page.locator('#pol-session-officeCidrs');
    await ta.waitFor();
    await ta.fill('');
    await ta.type('203.0.113.0/24\n198.51.100.0/24', { delay: 5 });
    if ((await ta.inputValue()) !== '203.0.113.0/24\n198.51.100.0/24') throw new Error('new line was eaten');
    await page.locator('button', { hasText: /Thêm mạng hiện tại|Add my current network/ }).click();
    await shot(page, `flow-office-networks-${L}`);
    const card = page.locator('section', { has: ta });
    await card.locator('.card-f .btn-primary').click();
    await page.waitForSelector('.toast');
    const saved = psql(`select settings->'session'->'officeCidrs' from orgs where slug='minh-an'`);
    if (!saved.includes('203.0.113.0/24') || !saved.includes('198.51.100.0/24')) throw new Error(`saved ${saved}`);
    // Put the demo back to its previous setting.
    await page.reload();
    await page.locator('#pol-session-from').selectOption(before);
    await page
      .locator('section', { has: page.locator('#pol-session-from') })
      .locator('.card-f .btn-primary')
      .click();
    const fromNow = () => psql(`select settings->'session'->>'from' from orgs where slug='minh-an'`);
    for (let i = 0; i < 20 && fromNow() !== before; i++) await sleep(250);
    if (fromNow() !== before) throw new Error('policy not restored');
  });

  // ---------- Feature completion flows ----------
  /** The machine the provision flow created on the new mock host (running, Windows template). */
  const restoreMachine = () => {
    const row = psql(
      `select id || '|' || external_ref || '|' || name from machines where host_id='${newHostId}' and external_ref is not null and kind = 'employee' order by created_at limit 1`,
    );
    const [id, ref, name] = row.split('|');
    if (!id || !ref) throw new Error('no machine on the new host');
    return { id, ref, name };
  };
  const waitFor = async (what, fn, ms = 30000) => {
    const end = Date.now() + ms;
    for (;;) {
      const v = fn();
      if (v) return v;
      if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
      await sleep(300);
    }
  };

  await step(
    'restore a file: back up → browse the backup → restore into a dated folder (never overwrites)',
    async () => {
      if (!newHostId || !mockDir) throw new Error('no mock host');
      const m = restoreMachine();
      // Earlier flows (bulk power, offboarding) may have left it off: start it from its page.
      if (psql(`select status from machines where id='${m.id}'`) === 'stopped') {
        await page.goto(`${BASE}/${L}/app/machines/${m.id}`);
        await page.locator('.oh button', { hasText: /^(Bật|Start)$/ }).click();
      }
      await waitFor('machine running', () => psql(`select status from machines where id='${m.id}'`) === 'running');
      const docs = path.join(
        mockDir,
        'vms',
        m.ref.replace(/[^a-zA-Z0-9_-]/g, '_'),
        'fs',
        'C',
        'Users',
        'agent',
        'Documents',
      );
      mkdirSync(docs, { recursive: true });
      writeFileSync(path.join(docs, 'Bao-cao-Q4.txt'), 'số liệu gốc');
      await page.goto(`${BASE}/${L}/app/machines/${m.id}?tab=backups`);
      const before = psql(`select count(*) from backups where machine_id='${m.id}'`);
      await page
        .locator('button', { hasText: /Sao lưu ngay|Back up now/ })
        .first()
        .click();
      await page.waitForSelector('.toast');
      await waitFor(
        'backup ok',
        () =>
          psql(`select count(*) from backups where machine_id='${m.id}' and status='ok' and location is not null`) !==
            '0' && psql(`select count(*) from backups where machine_id='${m.id}'`) !== before,
      );
      // The file now differs from the backup; restoring must not overwrite it.
      writeFileSync(path.join(docs, 'Bao-cao-Q4.txt'), 'bị sửa nhầm');
      await page.reload();
      await page.locator('button', { hasText: /Lấy lại một file|Restore a file/ }).click();
      await page.waitForSelector('[role="dialog"] [role="radio"]');
      await shot(page, `flow-restore-file-pick-${L}`);
      await page.click('[role="dialog"] .m-f .btn-primary'); // continue
      for (const folder of ['C:', 'Users', 'agent', 'Documents']) {
        await page.locator(`[role="dialog"] button[aria-label="${L === 'en' ? 'Open' : 'Mở'} ${folder}"]`).click();
        await page.waitForSelector('[role="dialog"] [role="listbox"]');
      }
      await page.locator('[role="dialog"] [role="option"]', { hasText: 'Bao-cao-Q4.txt' }).click();
      await shot(page, `flow-restore-file-browse-${L}`);
      await page.locator('[role="dialog"] .m-f .btn-primary').click(); // restore
      await page.waitForSelector('[role="dialog"] .note[role="status"] >> text=/Đã lấy lại vào|Restored to/', {
        timeout: 30000,
      });
      await shot(page, `flow-restore-file-done-${L}`);
      const folders = readdirSync(docs).filter((f) => /^(Đã khôi phục|Restored) /.test(f));
      if (folders.length === 0) throw new Error(`no restore folder in ${readdirSync(docs).join(', ')}`);
      const restored = readFileSync(path.join(docs, folders.at(-1), 'Bao-cao-Q4.txt'), 'utf8');
      if (restored !== 'số liệu gốc') throw new Error(`restored content: ${restored}`);
      if (readFileSync(path.join(docs, 'Bao-cao-Q4.txt'), 'utf8') !== 'bị sửa nhầm')
        throw new Error('original overwritten');
      const audit = psql(
        `select count(*) from audit_events where action='backup.restore_file' and target_id='${m.id}' and at > now() - interval '5 minutes'`,
      );
      if (audit === '0') throw new Error('no backup.restore_file audit event');
      await page.locator('[role="dialog"] .m-f .btn-primary').click(); // close
    },
  );

  await step('restore the whole machine as a new copy on a server with room', async () => {
    const m = restoreMachine();
    const beforeCount = Number(psql(`select count(*) from machines where host_id='${newHostId}'`));
    await page.goto(`${BASE}/${L}/app/machines/${m.id}?tab=backups&restore=machine`);
    await page.waitForSelector('[role="dialog"] [role="radio"]');
    const next = page.locator('[role="dialog"] .m-f .btn-primary');
    await next.click(); // backup chosen
    await page.waitForSelector('[role="dialog"] .badge.b-green'); // a server with room
    await page
      .locator('[role="dialog"] [role="radio"]', { hasText: /Khôi phục thành máy mới|Restore as a new computer/ })
      .click();
    await shot(page, `flow-restore-vm-mode-${L}`);
    await next.click(); // how
    await shot(page, `flow-restore-vm-confirm-${L}`);
    await next.click(); // create the copy
    await page.waitForSelector('[role="dialog"] .note[role="status"] >> text=/sẵn sàng|is ready/', { timeout: 60000 });
    await shot(page, `flow-restore-vm-done-${L}`);
    const copy = psql(
      `select id || '|' || status from machines where host_id='${newHostId}' and meta->'restoredFrom'->>'machineId'='${m.id}' order by created_at desc limit 1`,
    );
    const [copyId, status] = copy.split('|');
    if (!copyId || status !== 'running') throw new Error(`copy: ${copy}`);
    if (Number(psql(`select count(*) from machines where host_id='${newHostId}'`)) !== beforeCount + 1)
      throw new Error('expected exactly one new machine');
    await page.locator('[role="dialog"] a', { hasText: /Mở máy mới|Open the new computer/ }).click();
    await page.waitForURL(new RegExp(`/app/machines/${copyId}`));
  });

  await step('spending cap: owner saves a monthly cap and the action, usage bar shown, then clears it', async () => {
    await page.goto(`${BASE}/${L}/app/settings/billing`);
    const card = page.locator('[data-testid="spend-cap"]');
    await card.waitFor();
    await card.locator('input').fill('5000000');
    await card.locator('select').selectOption('stop_new_backups');
    await card.locator('.card-f .btn-primary').click();
    await page.waitForSelector('.toast >> text=/Đã lưu hạn mức|Spending cap saved/');
    const saved = psql(`select settings->'billing' from orgs where slug='minh-an'`);
    if (!saved.includes('5000000') || !saved.includes('stop_new_backups')) throw new Error(`saved ${saved}`);
    await card.locator('[role="meter"]').waitFor();
    await shot(page, `flow-spend-cap-${L}`);
    const audit = psql(
      `select count(*) from audit_events where action='billing.cap_update' and at > now() - interval '5 minutes'`,
    );
    if (audit === '0') throw new Error('no billing.cap_update audit');
    await card.locator('input').fill('');
    await card.locator('select').selectOption('notify');
    await card.locator('.card-f .btn-primary').click();
    await page.waitForSelector('.toast >> text=/Đã bỏ hạn mức|Spending cap removed/');
    const cleared = psql(`select settings->'billing'->>'cloudCapVnd' from orgs where slug='minh-an'`);
    if (cleared !== '') throw new Error(`cap not cleared: ${cleared}`);
  });

  await step('AI live view: embedded view-only viewer (grant mode view), graceful error without guacd', async () => {
    const agentId = psql(
      `select a.id from ai_agents a join machines m on m.id = a.machine_id join orgs o on o.id = a.org_id
       where o.slug='minh-an' and m.status='running' and a.status <> 'stopped' order by a.created_at limit 1`,
    );
    if (!agentId) throw new Error('no agent with a running machine');
    // The demo company's servers do not exist: put this computer on the live (mock) one.
    psql(
      `update machines set host_id='${newHostId}', external_ref=(select external_ref from machines where host_id='${newHostId}' and status='running' limit 1) || '-ai'
       where id=(select machine_id from ai_agents where id='${agentId}')`,
    );
    const grants = [];
    page.on('request', (r) => {
      if (/\/api\/v1\/machines\/[^/]+\/desktop$/.test(r.url()) && r.method() === 'POST') grants.push(r.postDataJSON());
    });
    const grantRes = page.waitForResponse((r) => /\/desktop$/.test(r.url()) && r.request().method() === 'POST');
    await page.goto(`${BASE}/${L}/app/agents/${agentId}`);
    await page.locator('[data-testid="agent-live"] .desk-embedded').waitFor();
    const res = await grantRes;
    const body = await res.json();
    if (res.status() !== 200 || body.mode !== 'view') throw new Error(`grant ${res.status()} ${JSON.stringify(body)}`);
    if (!grants.some((g) => g?.mode === 'view')) throw new Error('viewer did not ask for a view-only grant');
    // Windows asks who is signing in first; then, with no guacd here, the viewer shows its error state with a retry.
    const signIn = page.locator('[data-testid="agent-live"] .desk-signin');
    await signIn.locator('input').first().fill('ai');
    await signIn.locator('input[type=password]').fill('x');
    await signIn.locator('button[type=submit]').click();
    await page.waitForSelector('[data-testid="agent-live"] .desk-embedded[data-conn="error"]', { timeout: 30000 });
    await page.locator('[data-testid="agent-live"] .dark-ovl button', { hasText: /Kết nối lại|Reconnect/ }).waitFor();
    await shot(page, `flow-live-view-${L}`);
    // The owner of the org is not the agent's person in charge: control is explained, not offered.
    await page
      .locator('[data-testid="agent-live"] .live-note', { hasText: /Chỉ .* mới giành|Only .* can take control/ })
      .waitFor();
  });

  await step('installable app: manifest + service worker served, install steps on /me, no "Coming soon"', async () => {
    for (const loc of ['vi', 'en']) {
      const r = await page.request.get(`${BASE}/${loc}/manifest.webmanifest`);
      const m = await r.json();
      if (!r.ok() || m.display !== 'standalone' || m.start_url !== `/${loc}/me?source=pwa` || m.icons.length < 3)
        throw new Error(`manifest ${loc}: ${r.status()} ${JSON.stringify(m).slice(0, 120)}`);
      const icon = await page.request.get(`${BASE}${m.icons[1].src}`);
      if (!icon.ok() || !(icon.headers()['content-type'] ?? '').includes('image/png'))
        throw new Error('icon not served');
    }
    const sw = await page.request.get(`${BASE}/sw.js`);
    if (!sw.ok() || !(await sw.text()).includes('pc-shell')) throw new Error('service worker not served');
    const off = await page.request.get(`${BASE}/${L}/offline`);
    if (!off.ok()) throw new Error('offline page');
    // An employee no other flow signs out (email codes are rate limited per address).
    const lan = await signedIn(browser, 'ha@minhan.vn');
    await lan.page.goto(`${BASE}/${L}/me#apps`);
    const href = await lan.page.locator('link[rel="manifest"]').getAttribute('href');
    if (href !== `/${L}/manifest.webmanifest`) throw new Error(`manifest link ${href}`);
    const steps = lan.page.locator('[data-testid="install-steps"] li');
    await steps.first().waitFor();
    if ((await steps.count()) !== 4) throw new Error('expected 4 platform instructions');
    await lan.page.locator('#apps').scrollIntoViewIfNeeded();
    await shot(lan.page, `flow-install-app-${L}`);
    const meText = await lan.page.locator('main').innerText();
    if (/Coming soon|Sắp có/.test(meText)) throw new Error('"Coming soon" still shown on /me');
    // The service worker registers in production builds.
    await lan.page.waitForFunction(() => navigator.serviceWorker?.getRegistration().then((r) => !!r), null, {
      timeout: 10000,
    });
    await lan.ctx.close();
    const pub = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const lp = await pub.newPage();
    await lp.goto(`${BASE}/${L}`);
    await lp.locator('#install [data-testid="install-steps"]').waitFor();
    if (/Coming soon|Sắp có/.test(await lp.locator('main').innerText())) throw new Error('"Coming soon" on landing');
    await pub.close();
  });

  // Role changes rotate the session id: keep the owner's current cookie for the next run.
  await ownerCtx.storageState({ path: `${SESSION_DIR}/pc-smoke-minh_minhan_vn.json` });
  await browser.close();
};

main()
  .catch((e) => console.error(e))
  .finally(() => {
    for (const p of procs) p.kill();
    const failed = results.filter((r) => !r.ok);
    console.log(`\n${results.length - failed.length}/${results.length} flows passed`);
    process.exit(failed.length ? 1 : 0);
  });
