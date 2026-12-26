/**
 * A freshly installed server (deploy/setup.sh), used only through its public HTTPS address, the way a new customer does:
 * sign up with the emailed code, add an Ubuntu computer with the command the page shows, open it and work on it.
 *
 *   BASE_URL=https://… MAILBOX=/path/received-mail.txt ON_COMPUTER="ssh root@vps" node tests/e2e/internet.mjs
 *
 * MAILBOX: file where a test SMTP server appends each message. ON_COMPUTER: prefix that runs a command on the other computer.
 */
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { BASE, L, mcpClient, openBrowser, signUp, step, until } from './site.mjs';

const [prefix, ...prefixArgs] = process.env.ON_COMPUTER.split(' ');
const onComputer = (cmd) => {
  const r = spawnSync(prefix, [...prefixArgs, 'bash', '-c', cmd], { encoding: 'utf8', timeout: 900_000 });
  if (r.status !== 0) throw new Error(`on the computer: ${r.stdout.slice(-600)} ${r.stderr.slice(-600)}`);
  return r.stdout;
};
const { page, dir: SHOTS, shot, primary, close } = await openBrowser('internet');

try {
  await step('sign up: the code arrives by email, two-factor, company', () => signUp(page));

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

  const openInBrowser = async () => {
    await page.goto(`${BASE}/${L}/me`);
    await page.locator('a[href*="/session/"]').first().click();
    const form = page.locator('.desk-signin');
    await form.locator('input').first().fill(account.user);
    await form.locator('input[type=password]').fill(account.password);
    await form.locator('button[type=submit]').click();
    await page.locator('.tb .d-green').waitFor({ timeout: 60_000 });
  };
  const count = (program) => Number(onComputer(`pgrep -c -u ${account.user} ${program} || true`).trim());
  const file = (name) => onComputer(`cat ~${account.user}/${name} 2>/dev/null || true`).trim();

  await step('open it in the browser and work', async () => {
    await openInBrowser();
    await until('the desktop', () => count('xfce4-panel') > 0, 60_000);
    await page.waitForTimeout(8000);
    await shot('2-desktop');
    await page.mouse.click(610, 744); // the terminal, on the dock
    await until('terminal', () => count('xfce4-terminal') > 0);
    await page.waitForTimeout(2500);
    await page.keyboard.type('echo lam-viec-tu-xa > ~/ok.txt', { delay: 40 });
    await page.keyboard.press('Enter');
    await until('typed text', () => file('ok.txt') === 'lam-viec-tu-xa');
    await shot('3-working');
  });

  let ai;
  let does;
  await step('attach an AI agent on the page', async () => {
    await page.goto(`${BASE}/${L}/me`);
    await page.getByRole('button', { name: /^(Gắn AI vào máy này|Attach AI to this computer)$/ }).click();
    await primary.click();
    await shot('4-ai-permissions');
    await primary.click();
    ({ ai, does } = mcpClient(await page.locator('[role="dialog"] .code').innerText()));
    await primary.click();
  });

  await step('the AI uses the same screen: sees it, clicks, types', async () => {
    writeFileSync(path.join(SHOTS, `5-ai-sees-${L}.png`), Buffer.from((await does('screenshot')).image, 'base64'));
    const before = count('bash');
    await does('click', { x: 610, y: 744 });
    await until('a second terminal', () => count('bash') > before);
    await page.waitForTimeout(1500);
    await does('type_text', { text: 'echo "Báo cáo quý 4: đã xong 100% (tốt) ₫" > ~/ai.txt' });
    await does('press_keys', { keys: ['enter'] });
    await until('what the AI typed', () => file('ai.txt') === 'Báo cáo quý 4: đã xong 100% (tốt) ₫');
  });

  await step('the AI keeps to its folder; commands, websites and links out of the folder are refused', async () => {
    const note = '~/Documents/ghi-chu.txt';
    await does('write_file', { path: note, content: 'một\nhai\n' });
    if ((await does('read_file', { path: note })).text !== 'một\nhai\n') throw new Error('not what was written');
    if (!(await does('list_files', { path: '~/Documents' })).text.includes('ghi-chu.txt'))
      throw new Error('not listed');
    onComputer(`ln -sfn ~${account.user} ~${account.user}/Documents/link`);
    for (const [tool, args] of [
      ['read_file', { path: '~/ok.txt' }],
      ['read_file', { path: '~/Documents/../ok.txt' }],
      ['read_file', { path: '~/Documents/link/ok.txt' }],
      ['write_file', { path: '~/Documents/link/new.txt', content: 'x' }],
      ['run_command', { command: 'id' }],
      ['open_url', { url: 'https://example.com' }],
    ])
      if (!(await ai(tool, args)).refused) throw new Error(`${tool} ${JSON.stringify(args)} was not refused`);
    await does('move_to_trash', { path: note });
    if (file('Documents/ghi-chu.txt')) throw new Error('still there');
  });

  await step('after a restart the AI starts the desktop itself; the person then opens that same desktop', async () => {
    await page.goto(`${BASE}/${L}/me`);
    onComputer(`pkill -KILL -u ${account.user} || true`);
    await until('the desktop to end', () => count('xfce4-panel') === 0);
    await does('press_keys', { keys: ['ctrl', 'alt', 't'] });
    await until('a terminal', () => count('xfce4-terminal') > 0);
    await page.waitForTimeout(2500);
    await does('type_text', { text: 'echo ai $DISPLAY > ~/who.txt\n' });
    await until('the AI alone', () => file('who.txt').startsWith('ai :'));
    await openInBrowser();
    await page.waitForTimeout(4000);
    await page.keyboard.type('echo person $DISPLAY >> ~/who.txt', { delay: 40 });
    await page.keyboard.press('Enter');
    await until('the person', () => file('who.txt').includes('person'));
    await shot('6-same-desktop');
    const [a, b] = file('who.txt').split('\n');
    if (a.split(' ')[1] !== b.split(' ')[1]) throw new Error(`two desktops: ${a} / ${b}`);
  });

  if (process.env.COMPUTER_BACKUPS) {
    const machineUrl = async (name) => {
      await page.goto(`${BASE}/${L}/app/machines?kind=physical`);
      return `${BASE}${await page.locator(`a[href*="/app/machines/"]:has-text("${name}")`).first().getAttribute('href')}`;
    };
    const restoredFile = () => onComputer(`cat ~${account.user}/Documents/*/hop-dong.txt 2>/dev/null || true`).trim();
    /** Opens the newest copy, walks to the file and puts it back. */
    const restore = async (url) => {
      await page.goto(`${url}?tab=backups`);
      await page.locator('a[href*="restore=file&backup="]').first().click();
      const dialog = page.locator('[role="dialog"]');
      for (const name of ['home', account.user, 'Documents'])
        await dialog.getByRole('button', { name, exact: false }).first().click();
      await dialog.getByText('hop-dong.txt').first().click();
      await shot('7-restore');
      await primary.click();
      await until('the restored file', () => restoredFile() === 'Hợp đồng số 1', 60_000);
    };
    let old;
    await step('back up the computer’s files, lose one, get it back', async () => {
      onComputer(`echo 'Hợp đồng số 1' > ~${account.user}/Documents/hop-dong.txt`);
      old = await machineUrl('');
      await page.goto(`${old}?tab=backups`);
      const good = page.locator('table.t tbody .d-green');
      const before = await good.count(); // the automatic one
      const now = Date.now();
      await page.getByRole('button', { name: /Sao lưu ngay|Back up now/ }).click();
      await until(
        'the backup',
        async () => {
          await page.reload();
          return (await good.count()) > before;
        },
        120_000,
      );
      console.log(`     backup took ${Date.now() - now} ms`);
      onComputer(`rm ~${account.user}/Documents/hop-dong.txt`);
      await restore(old);
    });

    await step('the computer is lost: its files go to the one that replaces it', async () => {
      onComputer(
        `rm -r ~${account.user}/Documents/Đã* ~${account.user}/Documents/Restored* 2>/dev/null; systemctl stop pc-host`,
      );
      await page.goto(`${BASE}/${L}/me`);
      await page.locator('.ph .btn-secondary').click();
      await page.getByRole('tab', { name: 'Ubuntu' }).click();
      const command = await page.locator('[role="dialog"] .code').innerText();
      onComputer(`${command.replace('| sudo', '|')} --name may-moi`);
      await page.locator('[role="dialog"] .note:has-text("may-moi")').waitFor();
      await primary.click();
      await until(
        'the old computer to show as off',
        async () => {
          await page.goto(`${old}`);
          return !(await page.locator('main .st', { hasText: /^(Đang chạy|Running)$/ }).count());
        },
        200_000,
      );
      await restore(old);
    });
  }
} catch (e) {
  await shot('failed');
  console.log(`FAIL ${e.message}`);
  process.exitCode = 1;
}
await close();
