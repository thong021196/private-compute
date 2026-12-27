/**
 * A company with a rented VPS gives each of its people a computer of their own on it: from the command on the page to
 * working in the browser, AI, backups, a restart of the VPS and what the computers cannot reach. Run by run.sh.
 */
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BASE, L, mailTo, mcpClient, openBrowser, signUp, step, until } from '../site.mjs';

const { page, dir, shot, primary, close } = await openBrowser('vps-lab');
const MINUTES = 60_000; // without KVM the VPS is some 20 times slower than a real one
const VPS = path.join(path.dirname(fileURLToPath(import.meta.url)), 'vps.sh');
const vps = (command, stdio = ['ignore', 'pipe', 'inherit']) =>
  execFileSync(VPS, ['run', command], { encoding: 'utf8', stdio })?.trim();
const incus = (args) => vps(`incus --project private-compute ${args}`);
const quote = (s) => `'${s.replaceAll("'", "'\\''")}'`;
/** As root inside a computer; the exit code does not matter. */
const inside = (name, command) => incus(`exec ${name} -- sh -c ${quote(`${command} || true`)}`);
const file = (name, f) => inside(name, `cat /home/pc/${f} 2>/dev/null`);
const names = () => incus('list -f csv -c n').split('\n').filter(Boolean);
const dialog = page.locator('[role="dialog"]');
const option = dialog.locator('[role="radio"]');

async function provision(who, fillIn) {
  await page.goto(`${BASE}/${L}/app/machines?new=1`);
  await option.nth(who).click();
  await primary.click();
  await option.filter({ hasText: 'ubuntu-desktop' }).click();
  await primary.click();
  await dialog.locator('.chip.on').waitFor(); // it has chosen a size that fits
  await shot(`size-${who}`);
  await dialog.locator('.chip').first().click();
  await primary.click();
  await fillIn();
  await primary.click();
  await primary.click();
  const end = dialog.locator('.note', { hasText: /Đã sẵn sàng|Ready\.|không tạo được|couldn’t be created/ });
  await end.waitFor({ timeout: 20 * MINUTES });
  await shot(`made-${who}`);
  if (await dialog.locator('.note.err').count()) throw new Error(await dialog.locator('.note.err').innerText());
  await primary.click();
}

/** Opens the person's computer the way they do and waits for the desktop. */
async function openMine() {
  await page.goto(`${BASE}/${L}/me`);
  await page.locator('a[href*="/session/"]').first().click();
  await page.locator('.tb .d-green').waitFor({ timeout: 5 * MINUTES });
  if (await page.locator('.desk-signin').count()) throw new Error('it asked for a password');
}

try {
  let email;
  let mine;
  await step('sign up', async () => {
    email = await signUp(page);
  });

  await step('one command turns the empty VPS into a server; the page notices by itself', async () => {
    await page.goto(`${BASE}/${L}/app/hosts?connect=1`);
    await shot('connect'); // an Ubuntu server is the first choice
    await primary.click();
    const command = await dialog.locator('.code').innerText();
    if (!command.includes('--platform incus')) throw new Error(command);
    await shot('command');
    // Not on a server that is in use; the code stays good. (A server connected before may be connected again.)
    if (vps('test -e /etc/pc-host-firewall.nft || echo empty') === 'empty') {
      vps(`printf '#!/bin/sh\n' >/usr/local/bin/docker; chmod +x /usr/local/bin/docker`);
      if (!vps(`${command} 2>&1 || true`).includes('Docker is installed here')) throw new Error('it did not refuse');
      vps('rm /usr/local/bin/docker');
    }
    vps(command, 'inherit');
    await until('the server on the page', async () => (await dialog.locator('.check-li').count()) > 0, MINUTES);
    await shot('checks');
    await primary.click();
    await shot('name');
    await primary.click();
    await page.waitForURL(/\/app\/hosts\/hst_/);
    await shot('server');
  });

  await step('its template appears by itself', async () => {
    await until(
      'the template',
      async () => {
        await page.goto(`${BASE}/${L}/app/machines?view=templates`);
        return page.locator('main h2', { hasText: 'ubuntu-desktop' }).count();
      },
      3 * MINUTES,
    );
    await shot('template');
  });

  await step('make a computer for a person; they are told by email', async () => {
    await provision(0, async () => {
      await dialog.locator('input').first().fill('Phan');
      await page.locator('[role="option"]').first().click();
    });
    await mailTo(email, /^X-Pc-Kind: machine_ready$/m);
    [mine] = names();
  });

  await step('open it: no password is asked, and it works', async () => {
    await openMine();
    await until('the desktop', () => inside(mine, 'pgrep -c xfce4-panel') !== '0', 10 * MINUTES);
    await page.waitForTimeout(0.7 * MINUTES);
    await page.mouse.click(610, 744); // the terminal, on the dock
    await until('a terminal', () => inside(mine, 'pgrep -c xfce4-terminal') !== '0', 3 * MINUTES);
    await page.waitForTimeout(20_000);
    await page.keyboard.type('echo lam-viec > ~/ok.txt', { delay: 150 });
    await page.keyboard.press('Enter');
    await until('typed text', () => file(mine, 'ok.txt') === 'lam-viec', MINUTES);
    if (!inside(mine, 'date +%z').includes('+07')) throw new Error('its clock is not the company’s');
    await shot('desktop');
  });

  await step('an AI agent on the same computer sees it, types and keeps to its folder', async () => {
    await page.goto(`${BASE}/${L}/me`);
    await page.getByRole('button', { name: /^(Gắn AI vào máy này|Attach AI to this computer)$/ }).click();
    await primary.click();
    await primary.click();
    const { ai, does } = mcpClient(await dialog.locator('.code').innerText());
    await primary.click();
    writeFileSync(path.join(dir, `ai-sees-${L}.png`), Buffer.from((await does('screenshot')).image, 'base64'));
    await does('type_text', { text: 'echo "Báo cáo: xong 100% ₫" > ~/ai.txt\n' });
    await until('what the AI typed', () => file(mine, 'ai.txt') === 'Báo cáo: xong 100% ₫', MINUTES);
    const note = { path: '~/Documents/hop-dong.txt', content: 'Hợp đồng số 1\n'.repeat(20_000) };
    await does('write_file', note);
    if ((await does('read_file', { path: note.path })).text !== note.content) throw new Error('not what was written');
    for (const [tool, args] of [
      ['read_file', { path: '/etc/passwd' }],
      ['run_command', { command: 'id' }],
    ])
      if (!(await ai(tool, args)).refused) throw new Error(`${tool} was not refused`);
  });

  await step('files are backed up away from the VPS, and come back', async () => {
    await page.goto(`${BASE}/${L}/app/machines`);
    const url = `${BASE}${await page.locator('main table a[href*="/app/machines/mch_"]').first().getAttribute('href')}`;
    await page.goto(`${url}?tab=backups`);
    const good = page.locator('table.t tbody .d-green');
    const before = await good.count(); // the automatic one
    await page.getByRole('button', { name: /Sao lưu ngay|Back up now/ }).click();
    const more = async () => {
      await page.waitForTimeout(3000);
      await page.reload();
      return (await good.count()) > before;
    };
    await until('the backup', more, 10 * MINUTES);
    await shot('backups');
    inside(mine, 'rm /home/pc/Documents/hop-dong.txt');
    await page.locator('a[href*="restore=file&backup="]').first().click();
    for (const name of ['home', 'pc', 'Documents']) await dialog.getByRole('button', { name }).first().click();
    await dialog.getByText('hop-dong.txt').first().click();
    await primary.click();
    const restored = () => inside(mine, 'cat /home/pc/Documents/*/hop-dong.txt 2>/dev/null | wc -l') === '20000';
    await until('the restored file', restored, 5 * MINUTES);
  });

  await step('what a computer can and cannot reach', async () => {
    // A second one next to it, made by the server's own administrator; by the rules there is no room for it.
    const [other, server] = ['pc-other', vps("ip -4 -o addr show pcbr0 | awk '{print $4}' | cut -d/ -f1")];
    incus(`copy --instance-only --stateless ${mine} ${other}`);
    vps(`printf '' | incus --project private-compute file push - ${other}/etc/machine-id`);
    incus(`start ${other}`);
    const ipOf = (n) => incus(`list ${n} -f csv -c 4`).split(' ')[0];
    await until('its address', () => ipOf(other), 5 * MINUTES);
    const [a, b] = [ipOf(mine), ipOf(other)];
    await until('its desktop service', () => vps(`nc -z -w2 ${b} 3389 && echo open || true`) === 'open', 5 * MINUTES);
    const open = (host, port) =>
      inside(mine, `timeout 5 bash -c '</dev/tcp/${host}/${port}' 2>/dev/null && echo open`) === 'open';
    const must = (what, is, wanted) => {
      console.log(`     ${what}: ${is ? 'yes' : 'no'}`);
      if (is !== wanted) throw new Error(`${what}: ${is}`);
    };
    must('the internet', inside(mine, 'getent hosts archive.ubuntu.com && echo named').includes('named'), true);
    must('a website', open('archive.ubuntu.com', 80), true);
    must("another person's computer", open(b, 3389), false);
    must('SSH of the server', open(server, 22) || open('10.0.2.15', 22), false);
    must('Incus on the server', open(server, 8443), false);
    must('the provider’s data about the server', open('169.254.169.254', 80), false);
    inside(mine, `ip addr add ${b}/24 dev eth0; ip addr del ${a}/24 dev eth0`);
    must('the internet with a stolen address', open('91.189.91.83', 80), false);
    inside(mine, 'networkctl reconfigure eth0');
    await until('its own address again', () => inside(mine, `ip -4 addr show eth0`).includes(a), MINUTES);
    // Chrome locks its tabs in with this; when Ubuntu refuses, it does not start. (Chrome itself cannot be fetched here.)
    const lockIn = 'mkdir -p /opt/google/chrome && cp /usr/bin/unshare /opt/google/chrome/chrome';
    inside(mine, `[ -e /opt/google/chrome/chrome ] || { ${lockIn}; }`);
    const asPc = `runuser -u pc -- /opt/google/chrome/chrome -Urn true && echo works`;
    must('Chrome’s own protection', inside(mine, asPc) === 'works', true);
    // What somebody who took over the agent would try: a computer that is root on the server, or reads its disk.
    const asAgent = (instance) =>
      vps(
        `/opt/pc-host/node/bin/node -e ${quote(`
        const { incus } = JSON.parse(require('fs').readFileSync('/etc/pc-host/config.json')).driver;
        const body = JSON.stringify({ name: 'pc-evil', source: { type: 'image', alias: 'ubuntu-desktop' }, ...${JSON.stringify(instance)} });
        const o = { ...incus, method: 'POST', headers: { 'content-type': 'application/json' } };
        require('https').request('https://127.0.0.1:8443/1.0/instances?project=private-compute', o, (r) => {
          r.on('data', (d) => process.stdout.write(d));
        }).end(body);`)}`,
      );
    const own = { 'security.idmap.isolated': 'true' };
    const disk = { type: 'disk', path: '/server', source: '/etc' };
    for (const instance of [
      { config: { 'security.privileged': 'true' } },
      { config: { ...own, 'security.nesting': 'true' } },
      { config: { ...own, 'raw.lxc': 'lxc.apparmor.profile=unconfined' } },
      { config: own, devices: { server: disk } },
    ])
      must(`the agent may make ${JSON.stringify(instance)}`, !asAgent(instance).includes('"type":"error"'), false);
    // Its own limits, and an administrator who is nobody outside.
    const [size, ram] = inside(
      mine,
      "df -BG --output=size / | tail -1; awk '/MemTotal/{print $2}' /proc/meminfo",
    ).split('\n');
    must('40 GB of disk', Number.parseInt(size, 10) >= 38 && Number.parseInt(size, 10) <= 41, true);
    must('3 GB of memory', Number(ram) === 3 * 1024 * 1024, true);
    const root = vps(
      `for c in ${mine} ${other}; do ps -o uid= -p $(incus --project private-compute list $c -f csv -c p); done`,
    );
    const [u1, u2] = root.split('\n').map(Number);
    must('administrators are nobody on the server and differ', u1 > 65535 && u2 > 65535 && u1 !== u2, true);
    incus(`delete --force ${other}`);
  });

  await step('after a restart of the VPS everything is back by itself', async () => {
    execFileSync(VPS, ['stop'], { stdio: 'inherit' });
    execFileSync(VPS, ['start'], { stdio: 'inherit' });
    await until(
      'the computer',
      () => vps('true || true') === '' && incus(`list ${mine} -f csv -c s`) === 'RUNNING',
      10 * MINUTES,
    );
    await until(
      'its server on the page',
      async () => {
        await page.goto(`${BASE}/${L}/app/hosts`);
        return page.locator('main .d-green').count();
      },
      5 * MINUTES,
    );
    await page.waitForTimeout(MINUTES);
    await openMine();
    if (file(mine, 'ok.txt') !== 'lam-viec') throw new Error('the file is gone');
    const rules = vps('nft list table inet pc_host | grep -c drop');
    if (Number(rules) < 3) throw new Error('the firewall is not there');
  });

  await step('turn it off and on, change its size, delete it', async () => {
    await page.goto(`${BASE}/${L}/app/machines`);
    const id = /mch_\w+/.exec(
      await page.locator('main table a[href*="/app/machines/mch_"]').first().getAttribute('href'),
    )[0];
    const api = (method, p, data) =>
      page.request.fetch(`${BASE}/api/v1/machines${p}`, { method, data, headers: { origin: BASE } });
    const ok = async (r) => {
      if (!(await r).ok()) throw new Error(`${(await r).url()}: ${await (await r).text()}`);
    };
    const state = () => incus(`list ${mine} -f csv -c s`);
    await ok(api('POST', '/power', { machineIds: [id], action: 'stop' }));
    await until('off', () => state() === 'STOPPED', 5 * MINUTES);
    await ok(api('POST', '/power', { machineIds: [id], action: 'start' }));
    await until('on', () => state() === 'RUNNING', 5 * MINUTES);
    await page.goto(`${BASE}/${L}/app/machines/${id}?tab=settings`);
    await shot('settings');
    await ok(api('POST', `/${id}/resize`, { size: 'small' })); // takes effect while it runs
    const ram = () => Number(inside(mine, "awk '/MemTotal/{print $2}' /proc/meminfo"));
    await until('4 GB', () => ram() === 4 * 1024 * 1024, MINUTES);
    await ok(api('DELETE', `/${id}`, { confirmName: (await page.locator('h1').innerText()).trim() }));
    await until('gone', () => !names().includes(mine), 5 * MINUTES);
  });
} catch (e) {
  await shot('failed');
  console.log(`FAIL ${e.message}`);
  process.exitCode = 1;
}
await close();
