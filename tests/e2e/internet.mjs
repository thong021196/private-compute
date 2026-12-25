/**
 * A freshly installed server (deploy/setup.sh), used only through its public HTTPS address, the way a new customer does:
 * sign up with the emailed code, add an Ubuntu computer with the command the page shows, open it and work on it.
 *
 *   BASE_URL=https://… MAILBOX=/path/received-mail.txt ON_COMPUTER="ssh root@vps" node tests/e2e/internet.mjs
 *
 * MAILBOX: file where a test SMTP server appends each message. ON_COMPUTER: prefix that runs a command on the other computer.
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { generate } from 'otplib';
import { chromium } from 'playwright-core';

const { BASE_URL: BASE, MAILBOX, ON_COMPUTER, L = 'vi' } = process.env;
const SHOTS = path.join(path.dirname(fileURLToPath(import.meta.url)), 'results/internet');
mkdirSync(SHOTS, { recursive: true });
const [prefix, ...prefixArgs] = ON_COMPUTER.split(' ');
const onComputer = (cmd) => {
  const r = spawnSync(prefix, [...prefixArgs, 'bash', '-c', cmd], { encoding: 'utf8', timeout: 900_000 });
  if (r.status !== 0) throw new Error(`on the computer: ${r.stdout.slice(-600)} ${r.stderr.slice(-600)}`);
  return r.stdout;
};
const until = async (what, fn, ms = 30_000) => {
  for (const end = Date.now() + ms; ; ) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await new Promise((r) => setTimeout(r, 300));
  }
};
const step = async (name, fn) => {
  const t = Date.now();
  await fn();
  console.log(`PASS ${name} (${Date.now() - t} ms)`);
};

const browser = await chromium.launch({
  executablePath: process.env.CHROME ?? '/usr/bin/google-chrome',
  args: ['--no-sandbox'],
});
// A test server has a certificate of its own; a real domain does not need this.
const ctx = await browser.newContext({ viewport: { width: 1366, height: 768 }, ignoreHTTPSErrors: true });
const page = await ctx.newPage();
page.on('console', (m) => m.type() === 'error' && console.log(`  console: ${m.text().slice(0, 300)}`));
const shot = (name) => page.screenshot({ path: path.join(SHOTS, `${name}-${L}.png`) });
const primary = page.locator('[role="dialog"] .m-f .btn-primary');

try {
  await step('sign up: the code arrives by email, two-factor, company', async () => {
    const email = `chu-${Date.now() % 1e7}@congty.vn`;
    await page.goto(`${BASE}/${L}/signup`);
    await page.fill('input[type=email]', email);
    await page.fill('input[autocomplete=name]', 'Phan Anh');
    await page.click('button[type=submit]');
    const otp = page.locator('input[autocomplete="one-time-code"]');
    await otp.waitFor();
    const code = await until('email', () => {
      const mail = readFileSync(MAILBOX, 'utf8')
        .split('=====')
        .find((m) => m.includes(`To: ${email}`));
      return /^Subject:.*?(\d{6})/m.exec(mail ?? '')?.[1];
    });
    await otp.fill(code);
    await page.click('button[type=submit]');
    await page.locator('button:text-matches("ứng dụng xác thực|authenticator app")').click();
    await page.waitForSelector('.qr img');
    await otp.fill(await generate({ secret: (await page.locator('.mono').first().innerText()).replace(/\s+/g, '') }));
    await page.click('button[type=submit]');
    await page.waitForSelector('.codes');
    await page.check('input.chk');
    await page.locator('button.btn-primary').last().click();
    await page.fill('input[required] >> nth=0', `Công ty Tân Phát ${Date.now() % 1e5}`);
    await page.click('button[type=submit]');
    await page.waitForSelector('a[href*="/app/hosts?connect=1"]');
  });

  let account;
  await step('add an Ubuntu computer with the command on the page', async () => {
    await page.goto(`${BASE}/${L}/me`);
    await page.locator('.ph .btn-secondary').click();
    await page.getByRole('tab', { name: 'Ubuntu' }).click();
    const command = await page.locator('[role="dialog"] .code').innerText();
    await shot('1-add-ubuntu');
    const out = onComputer(command.replace('| sudo', '|'));
    account = { user: /User name: (\S+)/.exec(out)?.[1], password: /Password: +(\S+)/.exec(out)?.[1] };
    if (!account.password) throw new Error(`no account printed: ${out.slice(-400)}`);
    await page
      .locator('[role="dialog"] .note:has-text("đã kết nối"), [role="dialog"] .note:has-text("connected")')
      .waitFor();
    await primary.click();
  });

  await step('the computer opens nothing to the network', async () => {
    const ports = onComputer("ss -ltnH | awk '{print $4}'").split('\n');
    if (!ports.includes('127.0.0.1:3389')) throw new Error('remote desktop is not listening on loopback');
    if (ports.some((p) => /:(3389|3350)$/.test(p) && !/^(127\.0\.0\.1|\[::1\])/.test(p)))
      throw new Error(ports.join(' '));
  });

  await step('open it in the browser and work', async () => {
    await page.locator('a[href*="/session/"]').first().click();
    const form = page.locator('.desk-signin');
    await form.locator('input').first().fill(account.user);
    await form.locator('input[type=password]').fill(account.password);
    await form.locator('button[type=submit]').click();
    await page.locator('.tb .d-green').waitFor({ timeout: 60_000 });
    await until('the desktop', () => onComputer('pgrep -c xfce4-panel || true').trim() !== '0', 60_000);
    await page.waitForTimeout(8000);
    await shot('2-desktop');
    await page.mouse.click(610, 744); // the terminal, on the dock
    await until('terminal', () => onComputer('pgrep -c xfce4-terminal || true').trim() !== '0');
    await page.waitForTimeout(2500);
    await page.keyboard.type('echo lam-viec-tu-xa > ~/ok.txt', { delay: 40 });
    await page.keyboard.press('Enter');
    await until(
      'typed text',
      () => onComputer(`cat ~${account.user}/ok.txt 2>/dev/null || true`).trim() === 'lam-viec-tu-xa',
    );
    await shot('3-working');
  });
} catch (e) {
  await shot('failed');
  console.log(`FAIL ${e.message}`);
  process.exitCode = 1;
}
await browser.close();
