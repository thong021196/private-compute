/** People and AI agents keep working while one server after the other is switched off. Run by run.sh. */
import { spawnSync } from 'node:child_process';
import { BASE, L, mcpClient, openBrowser, signUp, step, until } from '../site.mjs';

const run = (cmd, ...args) => {
  const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: 900_000 });
  if (r.status !== 0) throw new Error(`${cmd} ${args[0]}: ${r.stdout.slice(-400)} ${r.stderr.slice(-400)}`);
  return r.stdout;
};
const node = (...args) => run('bash', 'tests/e2e/cluster/node.sh', ...args);
const [on, ...onArgs] = process.env.ON_COMPUTER.split(' ');
const onComputer = (cmd) => run(on, ...onArgs, 'bash', '-c', cmd);
/** Which server the computer's software is connected to. */
const holder = () => {
  const sql =
    "select gateway_url from hosts where gateway_url is not null and status = 'online' order by created_at desc limit 1";
  const url = run('psql', '-XAtq', 'postgres://pc:pc@10.88.0.1:5433/pc', '-c', sql).trim();
  return { 'http://10.88.0.11:4000': 1, 'http://10.88.0.12:4000': 2 }[url];
};

const { page, shot, primary, close } = await openBrowser('cluster');
const connected = page.locator('.tb .d-green');
const type = async (text) => {
  await page.keyboard.type(`echo ${text} >> ~/log.txt`, { delay: 40 });
  await page.keyboard.press('Enter');
  await until(
    `"${text}" on the computer`,
    () => onComputer('cat ~pc/log.txt 2>/dev/null || true').includes(text),
    60_000,
  );
};

try {
  await step('sign up, add a computer, open it, attach an AI agent', async () => {
    await signUp(page);
    onComputer('systemctl stop pc-host || true; pkill -KILL -u pc; sleep 2; userdel -rf pc 2>/dev/null; true');
    await page.goto(`${BASE}/${L}/me`);
    await page.locator('.ph .btn-secondary').click();
    await page.getByRole('tab', { name: 'Ubuntu' }).click();
    const command = await page.locator('[role="dialog"] .code').innerText();
    const out = onComputer(command.replace('| sudo', '|'));
    await page.locator('[role="dialog"] .note', { hasText: /đã kết nối|connected/ }).waitFor();
    await primary.click();
    await page.getByRole('button', { name: /^(Gắn AI vào máy này|Attach AI to this computer)$/ }).click();
    await primary.click();
    await primary.click();
    globalThis.ai = mcpClient(await page.locator('[role="dialog"] .code').innerText());
    await primary.click();
    await page.goto(`${BASE}/${L}/me`);
    await page.locator('a[href*="/session/"]').first().click();
    const form = page.locator('.desk-signin');
    await form.locator('input').first().fill('pc');
    await form.locator('input[type=password]').fill(/Password: +(\S+)/.exec(out)[1]);
    await form.locator('button[type=submit]').click();
    await connected.waitFor({ timeout: 60_000 });
    await page.waitForTimeout(12_000);
    await page.mouse.click(610, 744); // the terminal, on the dock
    await page.waitForTimeout(4000);
    await type('truoc');
  });

  for (const round of [1, 2]) {
    await step(`round ${round}: the server that has the computer is switched off`, async () => {
      const gone = holder();
      node('kill', gone);
      const t = Date.now();
      await until('the computer on the other server', () => holder() === 3 - gone, 60_000);
      console.log(`     the computer moved in ${Date.now() - t} ms`);
      const note = { path: '~/Documents/a.txt', content: `lần ${round}` };
      await until(
        'the AI agent',
        () =>
          globalThis.ai.does('write_file', note).then(
            () => true,
            () => false,
          ),
        60_000,
      );
      if ((await globalThis.ai.does('read_file', { path: note.path })).text !== note.content)
        throw new Error('not saved');
      console.log(`     the AI agent works after ${Date.now() - t} ms`);
      await page.waitForTimeout(3000);
      await connected.waitFor({ timeout: 90_000 });
      console.log(`     the open screen is back after ${Date.now() - t} ms`);
      await page.waitForTimeout(3000);
      await type(`sau-${round}`);
      await shot(`after-${round}`);
      await (await page.context().newPage()).goto(`${BASE}/${L}/app`).then((r) => {
        if (r.status() !== 200) throw new Error(`the site answered ${r.status()}`);
      });
      node('start', gone);
      await until(
        'the server to be back',
        () =>
          node('in', gone, `curl -fsS -H 'Host: may.localhost' http://10.88.0.1${gone}/api/v1/health || true`).includes(
            '"ok":true',
          ),
        120_000,
      );
    });
  }
} catch (e) {
  await shot('failed');
  console.log(`FAIL ${e.message}`);
  process.exitCode = 1;
}
await close();
