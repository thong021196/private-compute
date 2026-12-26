/** What the tests of an installed site share: a browser, signing up with the emailed code, and an MCP client. */
import { mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { generate } from 'otplib';
import { chromium } from 'playwright-core';

export const { BASE_URL: BASE, MAILBOX, L = 'vi' } = process.env;

export const until = async (what, fn, ms = 30_000) => {
  for (const end = Date.now() + ms; ; ) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await new Promise((r) => setTimeout(r, 300));
  }
};

export const step = async (name, fn) => {
  const t = Date.now();
  await fn();
  console.log(`PASS ${name} (${Date.now() - t} ms)`);
};

export async function openBrowser(results) {
  const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'results', results);
  mkdirSync(dir, { recursive: true });
  const browser = await chromium.launch({
    executablePath: process.env.CHROME ?? '/usr/bin/google-chrome',
    args: ['--no-sandbox'],
  });
  // A test server has a certificate of its own; a real domain does not need this.
  const ctx = await browser.newContext({ viewport: { width: 1366, height: 768 }, ignoreHTTPSErrors: true });
  const page = await ctx.newPage();
  page.on('console', (m) => m.type() === 'error' && console.log(`  console: ${m.text().slice(0, 300)}`));
  return {
    page,
    dir,
    shot: (name) => page.screenshot({ path: path.join(dir, `${name}-${L}.png`) }),
    primary: page.locator('[role="dialog"] .m-f .btn-primary'),
    close: () => browser.close(),
  };
}

/** The text of the newest message to `email` that matches. */
export const mailTo = (email, pattern) =>
  until('email', () => {
    for (const m of readFileSync(MAILBOX, 'utf8').split('=====').reverse()) {
      const hit = m.includes(`To: ${email}`) && pattern.exec(m);
      if (hit) return hit[1] ?? hit[0];
    }
    return null;
  });

/** A new person with two-factor sign-in and a company of their own. Returns their email address. */
export async function signUp(page) {
  const email = `chu-${Date.now() % 1e7}@congty.vn`;
  await page.goto(`${BASE}/${L}/signup`);
  await page.fill('input[type=email]', email);
  await page.fill('input[autocomplete=name]', 'Phan Anh');
  await page.click('button[type=submit]');
  const otp = page.locator('input[autocomplete="one-time-code"]');
  await otp.waitFor();
  await otp.fill(await mailTo(email, /^Subject:.*?(\d{6})/m));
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
  return email;
}

/** Calls tools the way any MCP client does, with the configuration the page shows. */
export function mcpClient(shownConfig) {
  const [{ url, headers }] = Object.values(JSON.parse(shownConfig).mcpServers);
  const ai = async (name, args = {}) => {
    const res = await fetch(url, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    });
    const { result, error } = await res.json();
    if (error) throw new Error(`${name}: ${error.message}`);
    const [content] = result.content;
    return { refused: !!result.isError, text: content.text ?? '', image: content.data };
  };
  const does = async (name, args) => {
    const r = await ai(name, args);
    if (r.refused) throw new Error(`${name}: ${r.text}`);
    return r;
  };
  return { ai, does };
}
