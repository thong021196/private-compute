// See desktop.sh. Real Chrome ⇄ web + gateway ⇄ guacd ⇄ outbound relay ⇄ agent ⇄ real RDP server.
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const BASE = process.env.APP_URL;
const GW = process.env.GATEWAY_URL;
const SHOTS = process.env.SHOTS;
const AGENT_DIR = process.env.AGENT_DIR;
const USER = process.env.LAB_USER ?? 'pclab';
const PASS = process.env.LAB_PASSWORD ?? 'Lab-pass-2026';
const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const psql = (q) => execFileSync('psql', [process.env.DATABASE_URL, '-Atc', q], { encoding: 'utf8' }).trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (what, fn, ms = 30_000) => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await sleep(200);
  }
};
let failed = 0;
const step = async (name, fn) => {
  const t = Date.now();
  try {
    await fn();
    console.log(`PASS ${name} (${Date.now() - t} ms)`);
  } catch (e) {
    failed++;
    for (const [n, x] of Object.entries({ lan, hoang })) await shot(x.page, `fail-${failed}-${n}`).catch(() => {});
    console.log(`FAIL ${name}: ${String(e?.stack ?? e).slice(0, 700)}`);
  }
};

const browser = await chromium.launch({
  executablePath: process.env.CHROME ?? '/usr/bin/google-chrome',
  args: ['--no-sandbox'],
});
/** A signed-in browser for a demo user (session row written directly: sign-in itself is covered by flows.mjs). */
async function as(email, locale) {
  const token = randomBytes(32).toString('base64url');
  const id = createHash('sha256').update(token).digest('hex');
  psql(
    `insert into sessions (id, user_id, org_id, mfa_passed, expires_at) select '${id}', u.id, m.org_id, true, now() + interval '8 hours' from users u join memberships m on m.user_id = u.id where u.email = '${email}'`,
  );
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, acceptDownloads: true });
  await ctx.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: BASE });
  await ctx.addCookies([{ name: 'pc_session', value: token, url: BASE }]);
  const page = await ctx.newPage();
  page.on(
    'response',
    (r) => r.status() >= 400 && console.log(`  ${r.status()} ${r.request().method()} ${r.url().replace(BASE, '')}`),
  );
  page.on('console', (m) => m.type() === 'error' && console.log(`  console: ${m.text().slice(0, 300)}`));
  if (process.env.DEBUG_WS)
    page.on('websocket', (w) => {
      const last = [];
      const first = [];
      const count = {};
      const add = (d) => (f) => {
        const t = String(f.payload);
        for (const m of t.matchAll(/(?:^|;)\d+\.([a-z]+)[,;]/g)) count[d + m[1]] = (count[d + m[1]] ?? 0) + 1;
        if (first.length < 60) first.push(`${d}${t.slice(0, 400)} …${t.length}`);
        last.push(`${d}${t.slice(0, 90)} …${t.length}… ${t.slice(-60)}`);
        if (last.length > 25) last.shift();
      };
      w.on('framesent', add('> '));
      w.on('framereceived', add('< '));
      w.on('close', () =>
        console.log(
          `  ws closed (${email}) ${JSON.stringify(count)}\n   first\n    ${first.join('\n    ')}\n   last\n    ${last.join('\n    ')}`,
        ),
      );
    });
  page.on('pageerror', (e) => console.log(`  page error (${email}): ${e.message}`));
  return { ctx, page, sid: id, L: locale };
}
/** What the person sees: average colour of the desktop picture around a point (0..1). */
const colorAt = (page, x, y) =>
  page.evaluate(
    ([fx, fy]) => {
      for (const c of [...document.querySelectorAll('.desk-screen canvas')].sort((a, b) => b.width - a.width)) {
        if (c.width < 300) continue;
        const d = c.getContext('2d').getImageData(Math.floor(c.width * fx), Math.floor(c.height * fy), 6, 6).data;
        let r = 0;
        let g = 0;
        let b = 0;
        for (let i = 0; i < d.length; i += 4) {
          r += d[i];
          g += d[i + 1];
          b += d[i + 2];
        }
        const n = d.length / 4;
        return [Math.round(r / n), Math.round(g / n), Math.round(b / n)];
      }
      return null;
    },
    [x, y],
  );
const near = (c, [r, g, b], tol = 24) =>
  !!c && Math.abs(c[0] - r) < tol && Math.abs(c[1] - g) < tol && Math.abs(c[2] - b) < tol;
const DESK = [0x0b, 0x5c, 0xad]; // the desktop colour set in lab.sh
const inSite = (args, opts = {}) => spawn('bash', [path.join(root, 'tests/e2e/lab.sh'), 'exec', ...args], opts);
const shot = (p, name) => p.screenshot({ path: path.join(SHOTS, `${name}.png`) });
const exists = (f) => existsSync(f);

const lan = await as('lan@minhan.vn', 'vi');
const hoang = await as('hoang@minhan.vn', 'en');
const agentCfg = path.join(AGENT_DIR, 'pc.json');
const CLI = path.join(root, 'apps/host-agent/dist/cli.js');
let agent;
const startAgent = () => {
  agent = inSite(['node', CLI, 'run', '--config', agentCfg], { stdio: ['ignore', 'pipe', 'pipe'] });
  agent.stdout.on('data', (d) => writeFileSync(path.join(SHOTS, 'agent.log'), d, { flag: 'a' }));
  agent.stderr.on('data', (d) => writeFileSync(path.join(SHOTS, 'agent.log'), d, { flag: 'a' }));
};
let machine;
/** Fills in our Windows sign-in form and waits for the desktop. */
const loginToDesktop = async (page) => {
  const form = page.locator('.desk-signin');
  const first = await Promise.race([
    form.waitFor({ timeout: 20_000 }).then(() => 'form'),
    page
      .locator('.tb .d-green')
      .waitFor({ timeout: 20_000 })
      .then(() => 'open'), // remembered in this tab
  ]);
  if (first === 'form') {
    await form.locator('input').first().fill(USER);
    await form.locator('input[type=password]').fill(PASS);
    await form.locator('button[type=submit]').click();
  }
  await until('the remote desktop picture', async () => near(await colorAt(page, 0.9, 0.9), DESK), 40_000);
};
/** Runs a command in the terminal on the remote desktop, by keyboard only. */
const typeRemote = async (page, cmd) => {
  await until('terminal window', async () => near(await colorAt(page, 0.3, 0.4), [255, 255, 255], 10), 15_000);
  await page.mouse.click(300, 250);
  await sleep(300);
  await page.keyboard.type(cmd, { delay: 25 });
  await page.keyboard.press('Enter');
};

await step('employee adds the office PC: wizard → installer code → the PC appears by itself', async () => {
  const p = lan.page;
  await p.goto(`${BASE}/vi/me`);
  await p.locator('.ph .btn-secondary').click();
  const code = (await p.locator('.pc-code').innerText()).trim();
  const href = await p.locator('a[href*="/downloads/windows"]').getAttribute('href');
  if (!href.includes(code)) throw new Error('download link has no code');
  await shot(p, '01-add-pc');
  await new Promise((resolve, reject) => {
    const r = inSite(
      [
        'node',
        CLI,
        'register',
        '--server',
        GW,
        '--code',
        code,
        '--platform',
        'pc',
        '--name',
        'MAY-CUA-LAN',
        '--config',
        agentCfg,
      ],
      { stdio: 'inherit' },
    );
    r.on('exit', (c) => (c === 0 ? resolve() : reject(new Error(`register exit ${c}`))));
  });
  startAgent();
  await p.locator('[role="dialog"] .note', { hasText: 'MAY-CUA-LAN' }).waitFor({ timeout: 20_000 });
  await shot(p, '02-pc-connected');
  await p.locator('[role="dialog"] .m-f .btn-primary').click();
  machine = psql(`select id from machines where name = 'MAY-CUA-LAN'`);
  await p.locator(`a[href="/vi/session/${machine}"]`).waitFor();
});

const HOMEDIR = '/tmp/pc-lab/home'; // writable by the person signed in on the computer
const fileText = (f) => (exists(`${HOMEDIR}/${f}`) ? readFileSync(`${HOMEDIR}/${f}`, 'utf8').trim() : null);
const reason = (page) => page.locator('.dark-ovl .small.muted2').innerText();

await step('employee opens the PC in the browser and works on it (screen, keyboard)', async () => {
  const p = lan.page;
  await p.goto(`${BASE}/vi/session/${machine}`);
  await loginToDesktop(p);
  await typeRemote(p, `echo lam-viec-tu-xa > ${HOMEDIR}/typed.txt`);
  await until('typed text on the computer', () => fileText('typed.txt') === 'lam-viec-tu-xa', 10_000);
  await shot(p, '03-working');
});

await step('the computer follows the window: resized while open, and reopened at another size', async () => {
  const p = lan.page;
  /** The terminal's left edge is a straight line at the same place on every row: a garbled picture is not. */
  const straight = async (what) => {
    const edges = () =>
      p.evaluate(() => {
        const c = [...document.querySelectorAll('.desk-screen canvas')].sort((a, b) => b.width - a.width)[0];
        const { width: w, data } = c.getContext('2d').getImageData(0, 0, c.width, Math.min(c.height, 430));
        const seen = new Set();
        for (let y = 75; y < 430 && (y + 1) * w * 4 <= data.length; y += 3) {
          let x = 0;
          while (x < w && !(data[(y * w + x) * 4] > 240 && data[(y * w + x) * 4 + 1] > 240)) x++;
          seen.add(x);
        }
        return { w, seen: [...seen] };
      });
    let last;
    await until(what, async () => {
      last = await edges();
      return last.seen.length === 1 && last.seen[0] < 100;
    }).catch((e) => {
      throw new Error(`${e.message} ${JSON.stringify(last)}`);
    });
  };
  for (const [width, height] of [
    [1367, 768],
    [1021, 701],
    [1919, 955],
  ]) {
    await p.setViewportSize({ width, height });
    await sleep(1500);
    await straight(`picture at ${width}x${height}`);
  }
  await p.goto('about:blank');
  await p.setViewportSize({ width: 1441, height: 877 });
  await p.goto(`${BASE}/vi/session/${machine}`);
  await loginToDesktop(p);
  await straight('picture after reopening');
  await p.setViewportSize({ width: 1280, height: 800 });
  await sleep(1500);
});

await step('copy and paste both ways, following the company policy', async () => {
  const p = lan.page;
  // Demo policy: pasting in is allowed, copying out is not.
  await p.evaluate(() => navigator.clipboard.writeText('dán từ laptop: Tiếng Việt'));
  await p.evaluate(() => window.dispatchEvent(new Event('focus')));
  await sleep(1500);
  await p.mouse.click(300, 250);
  await p.keyboard.type(`cat > ${HOMEDIR}/paste.txt <<X`, { delay: 25 });
  await p.keyboard.press('Enter');
  await p.keyboard.press('Shift+Insert');
  await sleep(500);
  await p.keyboard.press('Enter');
  await p.keyboard.type('X', { delay: 25 });
  await p.keyboard.press('Enter');
  const got = await until('pasted text', () => fileText('paste.txt'), 8000);
  if (got !== 'dán từ laptop: Tiếng Việt') throw new Error(`pasted: ${got}`);
});

await step('upload a file into the session', async () => {
  const p = lan.page;
  await p.locator('.tb button').first().click();
  await p.setInputFiles('input[type=file]', {
    name: 'bao-cao.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('doanh thu\n'.repeat(5000)),
  });
  await p.locator('section .ok').waitFor({ timeout: 15_000 });
  const f = execFileSync('bash', ['-c', 'ls /tmp/pc-drive-*/bao-cao.txt'], { encoding: 'utf8' }).trim();
  await until('whole file', () => readFileSync(f, 'utf8').length === 50_000, 5000);
  await p.locator('section .icon-btn').click();
});

const api = (who, method, url, data) =>
  who.page.request.fetch(`${BASE}/api/v1${url}`, { method, data, headers: { origin: BASE } });

await step(
  'nobody watches without consent; with it they see the same live screen, view only, until "End"',
  async () => {
    const refused = await api(hoang, 'POST', `/machines/${machine}/desktop`, {});
    if (refused.ok()) throw new Error('opened without consent');
    const vr = await (
      await api(hoang, 'POST', `/machines/${machine}/view-requests`, { mode: 'view', reason: 'Hỗ trợ' })
    ).json();
    await lan.page.locator('[role="alertdialog"] .btn-primary').click({ timeout: 15_000 });
    await until(
      'accepted',
      async () => (await (await api(hoang, 'GET', `/view-requests/${vr.id}`)).json()).status === 'accepted',
    );
    await hoang.page.goto(`${BASE}/en/session/${machine}?vr=${vr.id}`);
    await until('viewer sees the owner’s desktop', async () => near(await colorAt(hoang.page, 0.9, 0.9), DESK), 15_000);
    await sleep(1000);
    await shot(hoang.page, '04-admin-watching');
    await shot(lan.page, '05-employee-being-watched');
    // The viewer cannot type or click; the owner still can.
    await hoang.page.mouse.click(300, 250);
    await hoang.page.keyboard.type(`echo hack > ${HOMEDIR}/hack.txt`, { delay: 15 });
    await hoang.page.keyboard.press('Enter');
    await typeRemote(lan.page, `echo van-lam-viec > ${HOMEDIR}/still.txt`);
    await until('owner keeps working', () => fileText('still.txt') === 'van-lam-viec', 10_000);
    if (exists(`${HOMEDIR}/hack.txt`)) throw new Error('a view-only watcher could type');
    // The owner ends it: the watcher's screen closes at once, the owner's stays.
    await lan.page.locator('.pill button').first().click();
    await hoang.page.locator('.dark-ovl', { hasText: 'This session has ended' }).waitFor({ timeout: 5000 });
    if (!(await lan.page.locator('.tb .d-green').count())) throw new Error('the owner was cut off too');
  },
);

await step('the PC loses its connection: clear message; when it is back the work is still open', async () => {
  const p = lan.page;
  await typeRemote(p, `DAU_VET=con-nguyen; echo xong > ${HOMEDIR}/set.txt`);
  await until('typed on the PC', () => fileText('set.txt') === 'xong', 10_000);
  agent.kill('SIGTERM');
  try {
    execFileSync('pkill', ['-f', `run --config ${agentCfg}`]);
  } catch {
    /* already gone */
  }
  await p.locator('.dark-ovl .h2').waitFor({ timeout: 15_000 });
  await until('offline message', async () => /không kết nối/.test(await reason(p).catch(() => '')), 20_000);
  await shot(p, '06-pc-offline');
  startAgent();
  // Nobody presses anything: the viewer comes back by itself, with the password it still remembers.
  await p.locator('.tb .d-green').waitFor({ timeout: 60_000 });
  await loginToDesktop(p);
  await typeRemote(p, `echo $DAU_VET > ${HOMEDIR}/mark.txt`);
  await until('same session', () => fileText('mark.txt') === 'con-nguyen', 10_000);
});

await step('signing out everywhere closes the open computer immediately', async () => {
  const t0 = Date.now();
  psql(`delete from sessions where id = '${lan.sid}'`);
  await lan.page.locator('.dark-ovl .h2').waitFor({ timeout: 5000 });
  console.log(`  closed after ${Date.now() - t0} ms`);
});

await step(
  'a computer that wants the Windows password first (NLA, the Windows default): our form asks for it',
  async () => {
    // FreeRDP's own server with network-level authentication, on another "PC" in the same office.
    const hash = execFileSync('winpr-hash', ['-u', 'lan', '-p', 'Mat-khau-1', '-f', 'sam'], {
      encoding: 'utf8',
    }).trim();
    writeFileSync(path.join(AGENT_DIR, 'sam'), `${hash}\n`);
    inSite(
      [
        'bash',
        '-c',
        'Xvfb :77 -screen 0 1280x800x24 & sleep 1; DISPLAY=:77 xsetroot -solid "#1d7a46"; export DISPLAY=:77; while sleep 0.2; do stdbuf -oL freerdp-shadow-cli /port:3390 /bind-address:127.0.0.1 /sec:nla /sam-file:' +
          path.join(AGENT_DIR, 'sam') +
          ' -may-view; done >' +
          path.join(AGENT_DIR, 'nla.log') +
          ' 2>&1',
      ],
      { stdio: 'ignore' },
    );
    const c = await (await api(hoang, 'POST', '/machines/physical/codes', {})).json();
    const cfg = path.join(AGENT_DIR, 'nla.json');
    await new Promise((r) =>
      inSite([
        'node',
        CLI,
        'register',
        '--server',
        GW,
        '--code',
        c.code,
        '--platform',
        'pc',
        '--rdp-port',
        '3390',
        '--name',
        'PC-NLA',
        '--config',
        cfg,
      ]).on('exit', r),
    );
    inSite(['node', CLI, 'run', '--config', cfg], { stdio: 'ignore' });
    const m = await until(
      'connected',
      () =>
        psql(
          `select m.id from machines m join hosts h on h.id = m.host_id where m.name = 'PC-NLA' and h.status = 'online'`,
        ),
      20_000,
    );
    const lab = path.join(root, 'tests/e2e/lab.sh');
    const listening = async () => {
      await sleep(1000);
      await until('NLA server listening', () =>
        execFileSync('bash', [lab, 'exec', 'ss', '-ltn'], { encoding: 'utf8' }).includes('127.0.0.1:3390'),
      );
    };
    await listening();
    const p = hoang.page;
    await p.goto(`${BASE}/en/session/${m}`);
    const form = p.locator('.desk-signin');
    await form.waitFor({ timeout: 20_000 });
    await form.locator('input').first().fill('lan');
    await form.locator('input[type=password]').fill('sai-mat-khau');
    await form.locator('button[type=submit]').click();
    await p.locator('.desk-signin .note.err').waitFor({ timeout: 20_000 });
    await shot(p, '09-wrong-password');
    await listening(); // this test server restarts itself after a refused sign-in
    await form.locator('input[type=password]').fill('Mat-khau-1');
    await form.locator('button[type=submit]').click();
    // This server only sends a picture when its screen changes, and is not stable when it does, so ask the server itself.
    await until(
      'the computer accepted the sign-in',
      () => /Client from 127.0.0.1 is activated/.test(readFileSync(path.join(AGENT_DIR, 'nla.log'), 'utf8')),
      20_000,
    );
    if (await form.count()) throw new Error('the form is still there');
  },
);

await step('a computer created on a company server opens the same way: only the server dials out', async () => {
  // Mock hypervisor (nothing here can run real virtual machines); its "VM" screen is the site's real RDP server.
  const { code } = await (await api(hoang, 'POST', '/hosts/registration-codes', {})).json();
  const cfg = path.join(AGENT_DIR, 'server.json');
  const rc = await new Promise((r) =>
    inSite(
      ['node', CLI, 'register', '--server', GW, '--code', code]
        .concat(['--platform', 'mock', '--mock-desktop', '127.0.0.1:3389', '--name', 'MAY-CHU-ABC', '--config', cfg])
        .concat(['--data-dir', path.join(AGENT_DIR, 'mock')]),
    ).on('exit', r),
  );
  if (rc !== 0) throw new Error(`register exit ${rc}`);
  inSite(['node', CLI, 'run', '--config', cfg], { stdio: 'ignore' });
  const hostId = await until('server online', () =>
    psql(`select id from hosts where name = 'MAY-CHU-ABC' and status = 'online' and last_seen_at is not null`),
  );
  const templateId = await until('its templates', () =>
    psql(
      `select t.id from templates t join host_templates ht on ht.template_id = t.id where ht.host_id = '${hostId}' and t.os ilike 'windows%' limit 1`,
    ),
  );
  const res = await api(hoang, 'POST', '/machines/provision', {
    target: { type: 'user', userId: psql(`select id from users where email = 'hoang@minhan.vn'`) },
    templateId,
    size: 'small',
    hostId,
  });
  if (res.status() !== 201) throw new Error(`provision ${res.status()} ${await res.text()}`);
  const vm = await until(
    'created',
    () => psql(`select id from machines where host_id = '${hostId}' and status = 'running' limit 1`),
    60_000,
  );
  // The stand-in has only its own account (signing in by itself is tested in tests/e2e/pve-lab): ask for it.
  psql(`update machines set guest_password = null where id = '${vm}'`);
  await hoang.page.goto(`${BASE}/en/session/${vm}`);
  await loginToDesktop(hoang.page);
  await shot(hoang.page, '10-server-vm');
});

if (process.env.WINDOWS_SETUP) {
  const wine = (args, opts = {}) =>
    inSite(['xvfb-run', '-a', 'wine', ...args], { stdio: 'inherit', cwd: AGENT_DIR, ...opts });
  const exited = (p) => new Promise((r) => p.on('exit', r));
  let pc;
  await step('Windows: the downloaded installer knows its code, installs the service, and the PC opens', async () => {
    const p = hoang.page;
    await p.goto(`${BASE}/en/app/machines`);
    await p.locator('.ph .btn-secondary', { hasText: 'Add a computer' }).click();
    await p.locator('[role="dialog"] .m-f .btn-primary').click(); // for me
    const code = (await p.locator('.pc-code').innerText()).trim();
    const href = await p.locator('a[href*="/downloads/windows"]').getAttribute('href');
    const res = await fetch(href);
    const name = /filename="(.+)"/.exec(res.headers.get('content-disposition'))[1];
    if (!name.includes(code)) throw new Error(`file name without code: ${name}`);
    // Browsers add " (1)" to a second download; the installer must not care.
    const file = path.join(AGENT_DIR, name.replace('.exe', ' (1).exe'));
    writeFileSync(file, Buffer.from(await res.arrayBuffer()));
    const rc = await exited(wine([path.basename(file), '/S']));
    if (rc !== 0) throw new Error(`setup exit ${rc}`);
    // Keep the Windows session alive, as on a real PC (Wine stops services with the last window).
    wine(['node.exe', '-e', 'setInterval(()=>{},1e3)']).on('error', () => {});
    await p.locator('[role="dialog"] .note', { hasText: 'is connected' }).waitFor({ timeout: 60_000 });
    pc = psql(`select id from machines where kind = 'physical' order by created_at desc limit 1`);
    await shot(p, '07-windows-connected');
    await p.goto(`${BASE}/en/session/${pc}`);
    await loginToDesktop(p);
    await shot(p, '08-windows-agent-desktop');
  });
  await step('Windows: the uninstaller removes the service and its files', async () => {
    const dir = `${process.env.WINEPREFIX}/drive_c/Program Files/PrivateCompute`;
    await exited(wine(['C:\\Program Files\\PrivateCompute\\uninstall.exe', '/S']));
    await until(
      'files gone',
      () => !exists(`${dir}/pc-host.mjs`) && !exists(`${process.env.WINEPREFIX}/drive_c/ProgramData/PrivateCompute`),
      40_000,
    );
  });
}
const recovered = /pc_gateway_desktop_size_recovered_total (\d+)/.exec(
  await (await fetch('http://localhost:4400/metrics')).text(),
)?.[1];
if (recovered) console.log(`  (guacd lost the screen size ${recovered}×; the gateway recovered it)`);
await browser.close();
if (!process.env.KEEP) agent?.kill('SIGTERM');
console.log(failed ? `✘ ${failed} failed` : '✔ real desktop suite passed');
process.exit(failed ? 1 : 0);
