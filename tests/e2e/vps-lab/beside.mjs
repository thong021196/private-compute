/**
 * Two people get a light computer each on a server that already does other work in Docker (busy.sh). What runs there must
 * not notice: not the installation, not the computers, not their removal. Run like journey.mjs: site.sh node beside.mjs
 */
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BASE, L, openBrowser, signUp, step, until } from '../site.mjs';

const { page, shot, primary, close } = await openBrowser('vps-lab');
const MINUTES = 60_000;
const VPS = path.join(path.dirname(fileURLToPath(import.meta.url)), 'vps.sh');
const vps = (command, stdio = ['ignore', 'pipe', 'inherit']) =>
  execFileSync(VPS, ['run', command], { encoding: 'utf8', stdio, maxBuffer: 1e8 })?.trim();
const incus = (args) => vps(`incus --project private-compute ${args}`);
const quote = (s) => `'${s.replaceAll("'", "'\\''")}'`;
const inside = (name, command) => incus(`exec ${name} -- sh -c ${quote(`${command} || true`)}`);
const names = () => incus('list -f csv -c n').split('\n').filter(Boolean);
const ipOf = (n) => incus(`list ${n} -f csv -c 4`).split(' ')[0];
const dialog = page.locator('[role="dialog"]');
const option = dialog.locator('[role="radio"]');
const must = (what, is, wanted) => {
  console.log(`     ${what}: ${is}`);
  if (is !== wanted) throw new Error(`${what}: ${is}, not ${wanted}`);
};

/** The other work: the same containers, never restarted, and every request between them answered. */
const services = () =>
  vps(
    `docker ps -aq --no-trunc | sort | xargs docker inspect -f '{{.Name}} {{.State.StartedAt}} {{.RestartCount}} {{.State.Status}}'`,
  );
const failures = () => Number(vps('docker logs app-beat-1 2>&1 | grep -c FAIL || true'));
const website = () => vps('curl -s -o /dev/null -w "%{http_code}" http://10.0.2.15/ || true');
/**
 * The firewall without the rules of the computers' own network. Every start gives containers other addresses and lets
 * Docker and ufw come in another order; neither is a change.
 */
const firewall = () =>
  vps(
    `iptables-save | grep -v 'pcbr0\\|^#\\|^:' | sed -E 's/172\\.18\\.0\\.[0-9]+/container/' | sort; ufw status verbose; sysctl -n net.ipv4.ip_forward`,
  );
const freeGb = () => Number(vps('df -BM --output=avail / | tail -1 | tr -dc 0-9')) / 1024;
const packages = () => vps("dpkg -l | awk '/^ii/ { print $2, $3 }'");

async function provision(sharedAs) {
  await page.goto(`${BASE}/${L}/app/machines?new=1`);
  await option.nth(0).click();
  await primary.click();
  await option.filter({ hasText: 'ubuntu-desktop' }).click();
  await primary.click();
  await dialog.locator('.chip.on').waitFor();
  await shot(`beside-size-${sharedAs}`);
  if (!/Nhẹ|Light/.test(await dialog.locator('.chip.on').innerText()))
    throw new Error('it did not suggest the light size');
  await primary.click();
  await dialog.locator('input').first().fill('Phan');
  await page.locator('[role="option"]').first().click();
  await primary.click();
  await primary.click();
  await dialog
    .locator('.note', { hasText: /Đã sẵn sàng|Ready\.|không tạo được|couldn’t be created/ })
    .waitFor({ timeout: 20 * MINUTES });
  await shot(`beside-made-${sharedAs}`);
  if (await dialog.locator('.note.err').count()) throw new Error(await dialog.locator('.note.err').innerText());
  await primary.click();
}

try {
  const before = {
    services: services(),
    firewall: firewall(),
    packages: packages(),
    free: freeGb(),
    failures: failures(),
  };
  must('the other work answers', website(), '200');
  const same = (when) => {
    must(`${when}: the same services, not restarted`, services() === before.services, true);
    must(`${when}: failed requests between them`, failures() - before.failures, 0);
    must(`${when}: their website`, website(), '200');
    must(`${when}: the firewall that was there`, firewall() === before.firewall, true);
    console.log(`     ${when}: ${freeGb().toFixed(1)} GB of disk left`);
  };

  await step('sign up', () => signUp(page));

  await step('the command on the page sets it up next to the other work', async () => {
    await page.goto(`${BASE}/${L}/app/hosts?connect=1`);
    await option.nth(1).click();
    await shot('beside-connect');
    await primary.click();
    const command = await dialog.locator('.code').innerText();
    if (!command.includes('--platform incus --beside')) throw new Error(command);
    await shot('beside-command');
    if (!vps(`${command.replace(' --beside', '')} 2>&1 || true`).includes('Docker is installed here'))
      throw new Error('the ordinary one did not refuse');
    vps(command, 'inherit');
    // The test server has less free memory than one this is for: half of it holds one computer, and two are wanted here.
    vps(
      'sed -i "s/\\"besideRamMb\\": *[0-9]*/\\"besideRamMb\\": 6200/" /etc/pc-host/config.json; systemctl restart pc-host',
    );
    await until('the server on the page', async () => (await dialog.locator('.check-li').count()) > 0, MINUTES);
    await shot('beside-checks');
    await primary.click();
    await primary.click();
    await page.waitForURL(/\/app\/hosts\/hst_/);
    await shot('beside-server');
    same('installed');
    if (freeGb() < 12) throw new Error('too little disk left');
  });

  await step('two computers', async () => {
    await until(
      'the template',
      async () => {
        await page.goto(`${BASE}/${L}/app/machines?view=templates`);
        return page.locator('main h2', { hasText: 'ubuntu-desktop' }).count();
      },
      3 * MINUTES,
    );
    await provision(1);
    await provision(2);
    must('computers', names().length, 2);
    same('with two computers');
  });

  await step('open one: it works', async () => {
    await page.goto(`${BASE}/${L}/me`);
    await page.locator('a[href*="/session/"]').first().click();
    await page.locator('.tb .d-green').waitFor({ timeout: 5 * MINUTES });
    await until('the desktop', () => names().some((n) => inside(n, 'pgrep -c xfce4-panel') !== '0'), 10 * MINUTES);
    await page.waitForTimeout(0.7 * MINUTES);
    await shot('beside-desktop');
  });

  const reach = () => {
    const [mine, other] = names();
    const open = (host, port) =>
      inside(mine, `timeout 8 bash -c '</dev/tcp/${host}/${port}' 2>/dev/null && echo open`) === 'open';
    must('the internet', open('archive.ubuntu.com', 80), true);
    must("another person's computer", open(ipOf(other), 3389), false);
    const server = vps("ip -4 -o addr show pcbr0 | awk '{print $4}' | cut -d/ -f1");
    for (const [what, host, port] of [
      ['SSH of the server', server, 22],
      ['SSH of the server by its other address', '10.0.2.15', 22],
      ['a published service by the address of the server', '10.0.2.15', 80],
      ['a published service by the address of the computers’ network', server, 80],
      ['a service for the server only', '172.17.0.1', 8400],
      ['a private network the server is in', '10.0.2.2', 4300],
    ])
      must(what, open(host, port), false);
    for (const ip of vps(
      `docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}' $(docker ps -q)`,
    ).split(/\s+/)) {
      must(`the container ${ip}`, open(ip, 80) || open(ip, 5432), false);
      const back = vps(`docker exec app-beat-1 sh -c 'nc -z -w 5 ${ipOf(mine)} 3389 && echo open || true'`);
      must('a computer from a container', back === 'open', false);
    }
  };
  await step('a computer reaches the internet and nothing of the server', async () => reach());

  await step('a full computer does not take the disk of the server', async () => {
    const [mine] = names();
    const free = freeGb();
    const wrote = Number(
      inside(mine, 'dd if=/dev/urandom of=/home/pc/full bs=1M count=6000 2>/dev/null; du -m /home/pc/full | cut -f1'),
    );
    must('it stops at about 4 GB', wrote > 3000 && wrote < 4200, true);
    must('the server has what it had', Math.abs(freeGb() - free) < 0.3, true);
    inside(mine, 'rm /home/pc/full');
    same('after that');
  });

  if (process.env.RESTART !== '0')
    await step('after a restart of the server everything is back', async () => {
      execFileSync(VPS, ['restart'], { stdio: 'inherit' });
      await until(
        'the computers',
        () =>
          incus('list -f csv -c s')
            .split('\n')
            .every((s) => s === 'RUNNING'),
        10 * MINUTES,
      );
      await until('the website', () => website() === '200', 5 * MINUTES);
      await until('an address', () => names().every(ipOf), 5 * MINUTES);
      must('the firewall that was there', firewall() === before.firewall, true);
      reach();
    });

  await step('Docker restarted: the computers keep their network', async () => {
    vps('systemctl restart docker');
    await until('the website', () => website() === '200', 5 * MINUTES);
    reach();
  });

  await step('removed without a trace', async () => {
    const running = services();
    vps(`curl -fsSL http://10.0.2.2:4300/install/linux | sh -s -- --uninstall --purge --delete-computers`, 'inherit');
    must('the same services, not restarted', services() === running, true);
    must('the firewall that was there', firewall() === before.firewall, true);
    must(
      'no rules of ours',
      vps("iptables-save | grep -c pcbr0; nft list tables | grep -c 'pc_host\\|incus'; true"),
      '0\n0',
    );
    must('nothing of it runs', vps('pgrep -c "^(incus|lxc|pc-host|dnsmasq)" || true'), '0');
    must('the packages that were there', packages() === before.packages, true);
    must('no storage', vps('ls -d /var/lib/incus /etc/pc-host* /opt/pc-host 2>/dev/null; true'), '');
    must('the disk is free again', Math.abs(freeGb() - before.free) < 1, true);
    must('their website', website(), '200');
  });
} catch (e) {
  await shot('failed');
  console.log(`FAIL ${e.message}`);
  process.exitCode = 1;
}
await close();
