/**
 * Computers made from the Ubuntu template, on real virtual machines, through an installed site: the admin makes one,
 * its user opens it in the browser without a password, an AI agent works on it. Run by run.sh.
 */
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { BASE, L, mailTo, mcpClient, openBrowser, signUp, step, until } from '../site.mjs';

const { page, dir, shot, primary, close } = await openBrowser('pve-lab');
const MINUTES = 60_000; // without KVM these computers are some 20 times slower than real ones

/** Fills in the wizard and waits until the computer is made. `who`: position of the choice on its first step. */
async function make(who, fillIn) {
  await page.goto(`${BASE}/${L}/app/machines?new=1`);
  const option = page.locator('[role="dialog"] [role="radio"]');
  await option.nth(who).click();
  await primary.click();
  await option.filter({ hasText: 'ubuntu-desktop' }).click();
  await primary.click();
  await page.locator('[role="dialog"] .chip').first().click(); // the smallest
  await primary.click();
  await fillIn();
  await primary.click();
  await shot(`review-${who}`);
  await primary.click();
  await page
    .locator('[role="dialog"] .note', { hasText: /Đã sẵn sàng|Ready\.|không tạo được|couldn’t be created/ })
    .waitFor({ timeout: 25 * MINUTES });
  await shot(`made-${who}`);
  if (await page.locator('[role="dialog"] .note.err').count())
    throw new Error(await page.locator('[role="dialog"] .note.err').innerText());
  await primary.click();
}

try {
  let email;
  await step('sign up', async () => {
    email = await signUp(page);
  });

  await step('connect the server; its template appears by itself', async () => {
    await page.goto(`${BASE}/${L}/app/hosts?connect=1`);
    const option = page.locator('[role="dialog"] [role="radio"]');
    await option.nth(1).click(); // Proxmox VE
    await primary.click();
    const command = await page.locator('[role="dialog"] .code').innerText();
    execFileSync(process.env.CONNECT, [/--code (\S+)/.exec(command)[1]], { stdio: 'inherit' });
    await page.locator('[role="dialog"] .btn-primary:not([disabled])').waitFor();
    await until(
      'the template',
      async () => {
        await page.goto(`${BASE}/${L}/app/machines?view=templates`);
        return page.locator('main h2', { hasText: 'ubuntu-desktop' }).count();
      },
      2 * MINUTES,
    );
    await shot('template');
  });

  await step('make a computer for a person; they are told by email', async () => {
    await make(0, async () => {
      await page.locator('[role="dialog"] input').first().fill('Phan');
      await page.locator('[role="option"]').first().click();
    });
    await mailTo(email, /^X-Pc-Kind: machine_ready$/m);
  });

  await step('open it: no password is asked, and it works', async () => {
    await page.goto(`${BASE}/${L}/me`);
    await page.locator('a[href*="/session/"]').first().click();
    await page.locator('.tb .d-green').waitFor({ timeout: 5 * MINUTES });
    if (await page.locator('.desk-signin').count()) throw new Error('it asked for a password');
    await page.waitForTimeout(MINUTES);
    await shot('desktop');
  });

  await step('make a computer for an AI agent, which sees it, types and runs commands', async () => {
    await page.goto(`${BASE}/${L}/app/agents?new=1`);
    await page.locator('[role="dialog"] input').first().fill('Trợ lý kho');
    await primary.click();
    await primary.click(); // a new computer of its own, on the only server that has an Ubuntu template
    await shot('ai-permissions');
    await primary.click();
    const { ai, does } = mcpClient(await page.locator('[role="dialog"] .code').innerText());
    await primary.click();
    const seen = await until(
      'the AI’s computer',
      async () => {
        const r = await ai('screenshot').catch((e) => ({ refused: true, text: e.message }));
        return r.refused ? null : r;
      },
      25 * MINUTES,
    );
    if (!seen.image) throw new Error('no picture');
    const note = { path: '~/Documents/kho.txt', content: 'Tồn kho: đủ hàng\n'.repeat(6000) }; // more than fits in one call
    await does('write_file', note);
    if ((await does('read_file', { path: note.path })).text !== note.content) throw new Error('not what was written');
    if (!(await ai('read_file', { path: '/etc/passwd' })).refused) throw new Error('it read outside its folder');
    writeFileSync(path.join(dir, `ai-sees-${L}.png`), Buffer.from((await does('screenshot')).image, 'base64'));
  });
} catch (e) {
  await shot('failed');
  console.log(`FAIL ${e.message}`);
  process.exitCode = 1;
}
await close();
