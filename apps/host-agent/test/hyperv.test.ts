import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { HyperVDriver, virtualKeyCode } from '../src/drivers/hyperv';
import { encodeCommand, jsonArray, type PsExecutor, psInt, psQuote, psVmName } from '../src/drivers/powershell';
import type { VmSpec } from '../src/drivers/types';

const fixture = (name: string) => fs.readFileSync(path.join(__dirname, 'fixtures', 'hyperv', name), 'utf8');

/** Parses a PowerShell single-quoted literal the way PowerShell does. */
function psUnquote(lit: string): string {
  const q = /['\u2018\u2019\u201A\u201B]/;
  if (!q.test(lit[0] ?? '') || !q.test(lit.at(-1) ?? '')) throw new Error(`not a literal: ${lit}`);
  const inner = lit.slice(1, -1);
  let out = '';
  for (let i = 0; i < inner.length; i++) {
    const c = inner[i] ?? '';
    if (q.test(c)) {
      if (!q.test(inner[i + 1] ?? '')) throw new Error('unescaped quote inside literal');
      out += c;
      i++;
    } else out += c;
  }
  return out;
}

/** Splits a script into single-quoted literals and the code between them. */
function tokenize(script: string): { code: string; literals: string[] } {
  const literals: string[] = [];
  let code = '';
  let i = 0;
  const q = /['\u2018\u2019\u201A\u201B]/;
  while (i < script.length) {
    const c = script[i] ?? '';
    if (q.test(c)) {
      let j = i + 1;
      for (;;) {
        if (j >= script.length) throw new Error('unterminated literal');
        if (q.test(script[j] ?? '')) {
          if (q.test(script[j + 1] ?? '')) {
            j += 2;
            continue;
          }
          break;
        }
        j++;
      }
      literals.push(psUnquote(script.slice(i, j + 1)));
      code += "''";
      i = j + 1;
    } else {
      code += c;
      i++;
    }
  }
  return { code, literals };
}

function fakeExec(rules: [RegExp, string | ((s: string) => string)][]) {
  const scripts: string[] = [];
  const exec: PsExecutor = async (script) => {
    scripts.push(script);
    for (const [re, out] of rules) {
      if (re.test(script)) return { code: 0, stdout: typeof out === 'string' ? out : out(script), stderr: '' };
    }
    return { code: 0, stdout: '', stderr: '' };
  };
  return { exec, scripts };
}

const spec = (over: Partial<VmSpec> = {}): VmSpec => ({
  machineId: 'mch_7f3k92qd',
  name: 'Máy của Lan',
  os: 'Windows 11 Pro',
  vcpu: 4,
  ramMb: 8192,
  diskGb: 120,
  templateRef: 'D:\\PC\\Templates\\office-standard.vhdx',
  kind: 'employee',
  userEmail: 'lan@minhan.vn',
  userName: 'Trần Lan',
  ...over,
});

describe('PowerShell quoting', () => {
  it('quotes single quotes, smart quotes and expansion syntax safely', () => {
    const nasty = `a'; Remove-Item -Recurse C:\\ ; '$(calc)\`n${'\u2019'}x"y`;
    const lit = psQuote(nasty);
    expect(psUnquote(lit)).toBe(nasty);
    expect(tokenize(`Get-Item -LiteralPath ${lit}`).code).toBe("Get-Item -LiteralPath ''");
    expect(() => psQuote('a\0b')).toThrow(/NUL/);
    expect(psInt(42)).toBe('42');
    expect(() => psInt(1.5)).toThrow();
    expect(() => psInt(Number.NaN)).toThrow();
    expect(psVmName('pc-mch-1')).toBe("'pc-mch-1'");
    expect(() => psVmName("pc'; Stop-Computer; '")).toThrow(/invalid VM name/);
    expect(Buffer.from(encodeCommand('Get-VM'), 'base64').toString('utf16le')).toBe('Get-VM');
  });

  it('normalises ConvertTo-Json single objects to arrays', () => {
    expect(jsonArray('')).toEqual([]);
    expect(jsonArray('{"a":1}')).toEqual([{ a: 1 }]);
    expect(jsonArray('[{"a":1},{"a":2}]')).toHaveLength(2);
  });

  it('maps keys to Windows virtual-key codes', () => {
    expect(['ctrl', 'shift', 'a', '7', 'f5', 'enter', 'win'].map(virtualKeyCode)).toEqual([
      0x11, 0x10, 0x41, 0x37, 0x74, 0x0d, 0x5b,
    ]);
    expect(() => virtualKeyCode('ctrl;calc')).toThrow(/unsupported key/);
  });
});

describe('HyperVDriver', () => {
  it('reads capacity, CPU and inventory from fixture outputs', async () => {
    const { exec, scripts } = fakeExec([
      [/Get-VMHost/, fixture('capacity.json')],
      [/LoadPercentage/, '12.5\r\n'],
      [/Get-VM \|/, fixture('inventory-many.json')],
      [/Win32_OperatingSystem\)\.Caption/, 'Microsoft Windows Server 2022 Datacenter\r\n'],
    ]);
    const d = new HyperVDriver({ executor: exec, vhdPath: 'D:\\PC\\Disks' });
    expect(await d.capacity()).toEqual({ cpuCores: 48, ramMb: 262144, diskGb: 3726, diskUsedGb: 727 });
    expect(scripts[0]).toContain("[System.IO.Path]::GetPathRoot('D:\\PC\\Disks')");
    expect(await d.cpuPct()).toBe(12.5);
    expect(await d.inventory()).toEqual([
      { externalRef: 'pc-mch-7f3k92qd', status: 'running', ip: '10.0.5.23' },
      { externalRef: 'pc-mch-a1b2c3d4', status: 'stopped' },
    ]);
    expect(scripts.at(-1)).toContain("$_.Notes -like 'pc:*'");
    expect(await d.describeOs()).toBe('Microsoft Windows Server 2022 Datacenter');
  });

  it('parses a single-VM inventory and ignores link-local addresses', async () => {
    const { exec } = fakeExec([[/Get-VM \|/, fixture('inventory-one.json')]]);
    const d = new HyperVDriver({ executor: exec });
    expect(await d.inventory()).toEqual([{ externalRef: 'pc-mch-7f3k92qd', status: 'running' }]);
  });

  it('builds the provisioning script: differencing VHDX, Gen 2 VM, processor, memory, notes', async () => {
    let bootPolls = 0;
    const { exec, scripts } = fakeExec([
      [/FreePhysicalMemory/, fixture('reserve.json')],
      [/Heartbeat/, () => (++bootPolls < 2 ? fixture('boot-pending.json') : fixture('boot-ok.json'))],
    ]);
    const d = new HyperVDriver({
      executor: exec,
      vhdPath: 'D:\\PC\\Disks',
      vmPath: 'D:\\PC\\VMs',
      switchName: 'LAN',
      pollMs: 1,
    });
    const steps: string[] = [];
    const res = await d.createVm(spec(), (s) => steps.push(s));
    expect(steps).toEqual(['reserve_resources', 'create_disk', 'boot_install_connector', 'create_user']);
    expect(res).toEqual({ externalRef: 'pc-mch-7f3k92qd', ip: '10.0.5.23' });
    const create = scripts.find((s) => s.includes('New-VM')) ?? '';
    const lines = create.split('\n');
    expect(lines[0]).toBe(
      "New-VHD -Path 'D:\\PC\\Disks\\pc-mch-7f3k92qd.vhdx' -ParentPath 'D:\\PC\\Templates\\office-standard.vhdx' -Differencing | Out-Null",
    );
    expect(lines[1]).toContain('Resize-VHD -Path ');
    expect(lines[1]).toContain(`-SizeBytes ${120 * 1024 ** 3}`);
    expect(lines[2]).toBe(
      `New-VM -Name 'pc-mch-7f3k92qd' -Generation 2 -MemoryStartupBytes ${8192 * 1024 ** 2} -VHDPath 'D:\\PC\\Disks\\pc-mch-7f3k92qd.vhdx' -Path 'D:\\PC\\VMs' -SwitchName 'LAN' | Out-Null`,
    );
    expect(lines[3]).toBe("Set-VMProcessor -VMName 'pc-mch-7f3k92qd' -Count 4");
    expect(lines[4]).toBe(
      `Set-VMMemory -VMName 'pc-mch-7f3k92qd' -DynamicMemoryEnabled $false -StartupBytes ${8192 * 1024 ** 2}`,
    );
    expect(lines[5]).toContain("-SecureBootTemplate 'MicrosoftWindows'");
    expect(lines[6]).toContain("-Notes 'pc:mch_7f3k92qd'");
    expect(scripts).toContain("Start-VM -Name 'pc-mch-7f3k92qd'");
    const user = scripts.find((s) => s.includes('add-user')) ?? '';
    expect(user).toMatch(
      /^Invoke-Command -VMName 'pc-mch-7f3k92qd' -Credential \(Import-Clixml -LiteralPath '.+guest-credential\.xml'\)/,
    );
    expect(tokenize(user).literals.slice(-3)).toEqual([
      'C:\\Program Files\\PrivateCompute\\pc-connector.exe',
      'lan@minhan.vn',
      'Trần Lan',
    ]);
  });

  it('uses the Linux secure boot template for Linux guests and refuses when capacity is short', async () => {
    const { exec, scripts } = fakeExec([[/FreePhysicalMemory/, '{"freeRamMb":2048,"freeDiskGb":3000}']]);
    const d = new HyperVDriver({ executor: exec });
    await expect(d.createVm(spec(), () => {})).rejects.toMatchObject({ code: 'CAPACITY' });
    expect(scripts.some((s) => s.includes('New-VM'))).toBe(false);
    expect(d.createVmScript('pc-x', spec({ os: 'Ubuntu 24.04' }), 'D:\\t.vhdx')).toContain(
      "'MicrosoftUEFICertificateAuthority'",
    );
    await expect(
      new HyperVDriver({ executor: exec }).createVm(spec({ templateRef: null }), () => {}),
    ).rejects.toMatchObject({ code: 'INVALID' });
  });

  it('removes the VM when a later provisioning step fails', async () => {
    const scripts: string[] = [];
    const exec: PsExecutor = async (s) => {
      scripts.push(s);
      if (/FreePhysicalMemory/.test(s)) return { code: 0, stdout: fixture('reserve.json'), stderr: '' };
      if (/^Start-VM/.test(s))
        return { code: 1, stdout: '', stderr: "Start-VM : 'pc-mch-7f3k92qd' failed to start.\r\nmore" };
      return { code: 0, stdout: '', stderr: '' };
    };
    const d = new HyperVDriver({ executor: exec });
    await expect(d.createVm(spec(), () => {})).rejects.toThrow("Start-VM : 'pc-mch-7f3k92qd' failed to start.");
    expect(scripts.at(-1)).toContain("Remove-VM -Name 'pc-mch-7f3k92qd' -Force");
  });

  it('builds power, resize, delete and backup scripts', async () => {
    const { exec, scripts } = fakeExec([[/Export-VM/, fixture('backup.json')]]);
    const d = new HyperVDriver({ executor: exec, backupPath: 'E:\\PC-Backups' });
    await d.start('pc-a');
    await d.stop('pc-a');
    await d.restart('pc-a');
    expect(scripts.slice(0, 3)).toEqual([
      "Start-VM -Name 'pc-a'",
      "Stop-VM -Name 'pc-a' -Force",
      "Restart-VM -Name 'pc-a' -Force",
    ]);
    await d.resize('pc-a', { vcpu: 8, ramMb: 16384, diskGb: 200 });
    const resize = scripts.at(-1) ?? '';
    expect(resize).toContain("Set-VMProcessor -VMName 'pc-a' -Count 8");
    expect(resize).toContain(`Set-VMMemory -VMName 'pc-a' -StartupBytes ${16384 * 1024 ** 2}`);
    expect(resize).toContain(`Resize-VHD -Path $disk -SizeBytes ${200 * 1024 ** 3}`);
    expect(resize.indexOf('Stop-VM')).toBeLessThan(resize.indexOf('Set-VMProcessor'));
    await d.delete('pc-a');
    const del = scripts.at(-1) ?? '';
    expect(del).toContain("Stop-VM -Name 'pc-a' -TurnOff -Force");
    expect(del).toContain("Remove-VM -Name 'pc-a' -Force");
    expect(del).toContain('Remove-Item -LiteralPath $d -Force');
    const b = await d.backup('pc-a', { offsite: false });
    expect(b).toEqual({
      sizeBytes: 21474836480,
      location: 'E:\\PC-Backups\\local\\pc-mch-7f3k92qd\\2026-12-19T09-00-00-000Z',
    });
    const bs = scripts.at(-1) ?? '';
    expect(bs).toMatch(/^Checkpoint-VM -Name 'pc-a' -SnapshotName 'pc-backup-[0-9TZ-]+'/);
    expect(bs).toMatch(/Export-VM -Name 'pc-a' -Path 'E:\\PC-Backups\\local\\pc-a\\[0-9TZ-]+'/);
    expect(bs).toContain('Remove-VMSnapshot');
    await expect(d.start("pc'; Stop-Computer -Force; '")).rejects.toThrow(/invalid VM name/);
  });

  it('maps a "disks can only grow" failure to INVALID', async () => {
    const exec: PsExecutor = async () => ({ code: 1, stdout: '', stderr: 'disks can only grow\r\nAt line:6 char:40' });
    await expect(
      new HyperVDriver({ executor: exec }).resize('pc-a', { vcpu: 2, ramMb: 4096, diskGb: 10 }),
    ).rejects.toMatchObject({ code: 'INVALID' });
  });

  it('builds agent actions with every argument as an inert literal', async () => {
    const d = new HyperVDriver({ executor: fakeExec([]).exec });
    const evil = "C:\\Users\\agent\\a'; Remove-Item -Recurse -Force C:\\ ; $(Stop-Computer) '\u2019.txt";
    for (const tool of ['list_files', 'read_file', 'move_to_trash'] as const) {
      const s = d.actionScript('pc-a', tool, { path: evil });
      const { code, literals } = tokenize(s);
      expect(literals.at(-1)).toBe(evil);
      expect(code).not.toContain('Remove-Item -Recurse -Force C:');
      expect(code).not.toContain('Stop-Computer');
    }
    const w = tokenize(d.actionScript('pc-a', 'write_file', { path: 'C:\\a.txt', content: "x'); calc; ('" }));
    expect(w.literals.slice(-2)).toEqual(['C:\\a.txt', "x'); calc; ('"]);
    const run = tokenize(d.actionScript('pc-a', 'run_command', { command: 'dir & whoami' }));
    expect(run.literals.at(-1)).toBe('dir & whoami');
    const url = tokenize(d.actionScript('pc-a', 'open_url', { url: "https://x.vn/?q=';calc;'" }));
    expect(url.literals.at(-1)).toBe("https://x.vn/?q=';calc;'");
    const typed = tokenize(d.actionScript('pc-a', 'type_text', { text: "hello 'world'" }));
    expect(typed.code).toContain('MethodName TypeText');
    expect(typed.literals.at(-1)).toBe("hello 'world'");
    const unicode = d.actionScript('pc-a', 'type_text', { text: 'Xin chào' });
    expect(unicode).toContain('Invoke-Command'); // non-ASCII goes through the connector
    const keys = d.actionScript('pc-a', 'press_keys', { keys: ['ctrl', 'shift', 'esc'] });
    expect(keys.match(/PressKey/g)).toHaveLength(3);
    expect(
      keys.indexOf('keyCode = [int32]27 } | Out-Null\nInvoke-CimMethod -InputObject $kb -MethodName ReleaseKey'),
    ).toBeGreaterThan(0);
    const click = d.actionScript('pc-a', 'click', { x: 10, y: 20, button: 'right', double: true });
    expect(click).toContain('horizontalPosition = [int32]10; verticalPosition = [int32]20');
    expect(click).toContain('1..2 |');
    expect(click).toContain('buttonIndex = [int32]2');
    expect(() => d.actionScript('pc-a', 'click', { x: '1; calc', y: 2 })).toThrow();
    const shot = d.actionScript('pc-a', 'screenshot', {});
    expect(shot).toContain("-Filter 'ElementName=''pc-a'''");
    expect(shot).toContain('GetVirtualSystemThumbnailImage');
  });

  it('parses action outputs (list, read, run, screenshot RGB565 → PNG)', async () => {
    const thumb = Buffer.alloc(4 * 2 * 2, 0xff).toString('base64'); // 4x2 white RGB565
    const { exec } = fakeExec([
      [/Get-ChildItem -LiteralPath \$p/, fixture('list.json')],
      [/ReadAllText/, 'line 1\r\nline 2  \r\n'],
      [/cmd\.exe/, fixture('run.json')],
      [/GetVirtualSystemThumbnailImage/, `${thumb}\r\n`],
      [/WriteAllText/, '11\r\n'],
    ]);
    const d = new HyperVDriver({ executor: exec, screenshotSize: { width: 4, height: 2 } });
    const list = (await d.action('pc-a', 'list_files', { path: 'C:\\Users\\agent\\Documents' })) as {
      entries: unknown[];
    };
    expect(list.entries).toHaveLength(2);
    expect(await d.action('pc-a', 'read_file', { path: 'C:\\a.txt' })).toEqual({
      path: 'C:\\a.txt',
      content: 'line 1\r\nline 2  ',
      size: 16,
    });
    expect(await d.action('pc-a', 'run_command', { command: 'dir' })).toMatchObject({ exitCode: 0 });
    expect(await d.action('pc-a', 'write_file', { path: 'C:\\a.txt', content: 'hello world' })).toEqual({
      path: 'C:\\a.txt',
      bytes: 11,
    });
    const shot = (await d.action('pc-a', 'screenshot', {})) as { data: string; width: number };
    expect(shot.width).toBe(4);
    expect(Buffer.from(shot.data, 'base64').subarray(1, 4).toString()).toBe('PNG');
  });

  it('maps "VM not found" errors to NOT_FOUND', async () => {
    const exec: PsExecutor = async () => ({
      code: 1,
      stdout: '',
      stderr:
        'Start-VM : Hyper-V was unable to find a virtual machine with name "pc-x".\r\n    + CategoryInfo : InvalidArgument: (pc-x:String) [Start-VM], VirtualizationException\r\n    + FullyQualifiedErrorId : InvalidParameter,Microsoft.HyperV.PowerShell.Commands.StartVM',
    });
    await expect(new HyperVDriver({ executor: exec }).start('pc-x')).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});
