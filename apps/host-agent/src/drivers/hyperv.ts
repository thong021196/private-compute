/**
 * Windows Hyper-V driver. Builds PowerShell scripts (Hyper-V module + CIM) and runs them through
 * an injectable executor, so the exact commands are unit-tested without Windows.
 *
 * - Disks: differencing VHDX on the template's parent VHDX (`New-VHD -Differencing`), grown with Resize-VHD.
 * - VMs: `New-VM -Generation 2`, `Set-VMProcessor`, `Set-VMMemory`, notes tag `pc:<machineId>`.
 * - Backups: `Checkpoint-VM` (production checkpoint) + `Export-VM`, then the checkpoint is merged.
 * - Agent actions: screen/mouse/keyboard through Msvm_* CIM classes on the host; files and
 *   commands through PowerShell Direct (`Invoke-Command -VMName`) with a DPAPI-protected guest credential.
 */
import os from 'node:os';
import path from 'node:path';
import {
  type BackupResult,
  type Capacity,
  type InventoryItem,
  MAX_FILE_CONTENT,
  PROVISION_STEPS,
  type ToolName,
} from '@pc/protocol';
import { encodePng, rgb565ToRgb } from '../png';
import { createPowerShellExecutor, jsonArray, type PsExecutor, psInt, psQuote, psVmName } from './powershell';
import { dnsName } from './proxmox';
import { type Driver, DriverError, type ProgressFn, sleep, type VmSpec } from './types';

export interface HyperVOptions {
  vmPath?: string; // where VM configs live
  vhdPath?: string; // where differencing disks are created
  switchName?: string;
  backupPath?: string;
  defaultTemplate?: string; // parent VHDX path used when the job carries none
  guestCredentialPath?: string; // Export-Clixml'd PSCredential (DPAPI, machine/user bound)
  connectorPath?: string; // in-guest connector
  executor?: PsExecutor;
  pollMs?: number;
  bootTimeoutMs?: number;
  screenshotSize?: { width: number; height: number };
}

const VK: Record<string, number> = {
  ctrl: 0x11,
  control: 0x11,
  shift: 0x10,
  alt: 0x12,
  win: 0x5b,
  meta: 0x5b,
  cmd: 0x5b,
  super: 0x5b,
  enter: 0x0d,
  return: 0x0d,
  esc: 0x1b,
  escape: 0x1b,
  tab: 0x09,
  space: 0x20,
  backspace: 0x08,
  delete: 0x2e,
  del: 0x2e,
  insert: 0x2d,
  home: 0x24,
  end: 0x23,
  pageup: 0x21,
  pagedown: 0x22,
  left: 0x25,
  up: 0x26,
  right: 0x27,
  down: 0x28,
};

export function virtualKeyCode(key: string): number {
  const l = key.toLowerCase();
  const known = VK[l];
  if (known !== undefined) return known;
  if (/^[a-z]$/.test(l)) return l.toUpperCase().charCodeAt(0);
  if (/^[0-9]$/.test(l)) return l.charCodeAt(0);
  const f = /^f([1-9]|1[0-2])$/.exec(l);
  if (f) return 0x6f + Number(f[1]);
  throw new DriverError('INVALID', `unsupported key "${key}"`);
}

const GB = 1024 ** 3;
const MB = 1024 ** 2;

export class HyperVDriver implements Driver {
  readonly platform = 'hyperv' as const;
  private readonly exec: PsExecutor;
  private readonly o: Required<Omit<HyperVOptions, 'executor' | 'defaultTemplate'>> &
    Pick<HyperVOptions, 'defaultTemplate'>;

  constructor(opts: HyperVOptions = {}) {
    this.exec = opts.executor ?? createPowerShellExecutor();
    this.o = {
      vmPath: 'C:\\ProgramData\\PrivateCompute\\VMs',
      vhdPath: 'C:\\ProgramData\\PrivateCompute\\Disks',
      switchName: 'Default Switch',
      backupPath: 'C:\\ProgramData\\PrivateCompute\\Backups',
      guestCredentialPath: 'C:\\ProgramData\\PrivateCompute\\guest-credential.xml',
      connectorPath: 'C:\\Program Files\\PrivateCompute\\pc-connector.exe',
      pollMs: 2000,
      bootTimeoutMs: 5 * 60_000,
      screenshotSize: { width: 640, height: 480 },
      ...opts,
    };
  }

  /** Runs a script; non-zero exit → DriverError with the first line of stderr. */
  async run(script: string, timeoutMs?: number, opts: { raw?: boolean } = {}): Promise<string> {
    const r = await this.exec(script, { timeoutMs });
    if (r.code !== 0) {
      const first = r.stderr.split(/\r?\n/).find((l) => l.trim()) ?? `exit code ${r.code}`;
      throw new DriverError(
        /ObjectNotFound|was unable to find|not find a virtual machine/i.test(r.stderr) ? 'NOT_FOUND' : 'BACKEND',
        first.trim().slice(0, 300),
      );
    }
    return opts.raw ? r.stdout : r.stdout.trim();
  }

  private vmName(ref: string) {
    return psVmName(ref);
  }

  private guest(scriptBlock: string, args: string[], ref: string) {
    return (
      `Invoke-Command -VMName ${this.vmName(ref)} -Credential (Import-Clixml -LiteralPath ${psQuote(this.o.guestCredentialPath)}) ` +
      `-ScriptBlock { ${scriptBlock} } -ArgumentList ${args.length ? args.map(psQuote).join(', ') : '@()'}`
    );
  }

  private cimVm(ref: string) {
    return `$vm = Get-CimInstance -Namespace root\\virtualization\\v2 -ClassName Msvm_ComputerSystem -Filter ${psQuote(`ElementName='${ref}'`)}; if (-not $vm) { throw 'virtual machine not found' }`;
  }

  // ---------- host ----------
  async describeOs(): Promise<string> {
    return (await this.run('(Get-CimInstance Win32_OperatingSystem).Caption')) || 'Windows Server (Hyper-V)';
  }

  async capacity(): Promise<Capacity> {
    const out = await this.run(
      `$h = Get-VMHost; $d = [System.IO.DriveInfo]::new([System.IO.Path]::GetPathRoot(${psQuote(this.o.vhdPath)})); ` +
        `[pscustomobject]@{ cpuCores = $h.LogicalProcessorCount; memoryBytes = $h.MemoryCapacity; diskTotal = $d.TotalSize; diskFree = $d.AvailableFreeSpace } | ConvertTo-Json -Compress`,
    );
    const j = JSON.parse(out) as { cpuCores: number; memoryBytes: number; diskTotal: number; diskFree: number };
    return {
      cpuCores: j.cpuCores,
      ramMb: Math.floor(j.memoryBytes / MB),
      diskGb: Math.floor(j.diskTotal / GB),
      diskUsedGb: Math.ceil((j.diskTotal - j.diskFree) / GB),
    };
  }

  async cpuPct(): Promise<number> {
    const out = await this.run(
      '(Get-CimInstance Win32_Processor | Measure-Object -Property LoadPercentage -Average).Average',
    );
    const n = Number(out);
    return Number.isFinite(n) ? Math.max(0, Math.min(100, n)) : 0;
  }

  async inventory(): Promise<InventoryItem[]> {
    const out = await this.run(
      "Get-VM | Where-Object { $_.Notes -like 'pc:*' } | ForEach-Object { [pscustomobject]@{ name = $_.Name; state = $_.State.ToString(); ips = @($_.NetworkAdapters | ForEach-Object { $_.IPAddresses }) } } | ConvertTo-Json -Depth 4 -Compress",
    );
    return jsonArray<{ name: string; state: string; ips: string[] | string | null }>(out).map((v) => {
      const ips = Array.isArray(v.ips) ? v.ips : v.ips ? [v.ips] : [];
      const ip = ips.find((a) => /^\d+\.\d+\.\d+\.\d+$/.test(a) && !a.startsWith('169.254.'));
      return { externalRef: v.name, status: v.state === 'Running' ? 'running' : 'stopped', ...(ip ? { ip } : {}) };
    });
  }

  // ---------- lifecycle ----------
  createVmScript(name: string, spec: VmSpec, parent: string): string {
    const vhd = path.win32.join(this.o.vhdPath, `${name}.vhdx`);
    const linux = !/windows/i.test(spec.os);
    const n = this.vmName(name);
    return [
      `New-VHD -Path ${psQuote(vhd)} -ParentPath ${psQuote(parent)} -Differencing | Out-Null`,
      `$v = Get-VHD -Path ${psQuote(vhd)}; if ($v.Size -lt ${psInt(spec.diskGb * GB)}) { Resize-VHD -Path ${psQuote(vhd)} -SizeBytes ${psInt(spec.diskGb * GB)} }`,
      `New-VM -Name ${n} -Generation 2 -MemoryStartupBytes ${psInt(spec.ramMb * MB)} -VHDPath ${psQuote(vhd)} -Path ${psQuote(this.o.vmPath)} -SwitchName ${psQuote(this.o.switchName)} | Out-Null`,
      `Set-VMProcessor -VMName ${n} -Count ${psInt(spec.vcpu)}`,
      `Set-VMMemory -VMName ${n} -DynamicMemoryEnabled $false -StartupBytes ${psInt(spec.ramMb * MB)}`,
      `Set-VMFirmware -VMName ${n} -EnableSecureBoot On -SecureBootTemplate ${psQuote(linux ? 'MicrosoftUEFICertificateAuthority' : 'MicrosoftWindows')}`,
      `Set-VM -Name ${n} -Notes ${psQuote(`pc:${spec.machineId ?? name}`)} -AutomaticStartAction Start -AutomaticStopAction ShutDown -CheckpointType Production`,
      `Enable-VMIntegrationService -VMName ${n} -Name 'Guest Service Interface'`,
    ].join('\n');
  }

  async createVm(spec: VmSpec, onProgress: ProgressFn) {
    const [reserve, disk, boot, user] = PROVISION_STEPS;
    const parent = spec.templateRef && /\.vhdx?$/i.test(spec.templateRef) ? spec.templateRef : this.o.defaultTemplate;
    if (!parent) throw new DriverError('INVALID', 'no Hyper-V template disk configured for this machine');

    onProgress(reserve.key, reserve.progress);
    const free = JSON.parse(
      await this.run(
        `$os = Get-CimInstance Win32_OperatingSystem; $d = [System.IO.DriveInfo]::new([System.IO.Path]::GetPathRoot(${psQuote(this.o.vhdPath)})); ` +
          '[pscustomobject]@{ freeRamMb = [math]::Floor($os.FreePhysicalMemory / 1024); freeDiskGb = [math]::Floor($d.AvailableFreeSpace / 1GB) } | ConvertTo-Json -Compress',
      ),
    ) as { freeRamMb: number; freeDiskGb: number };
    if (spec.ramMb > free.freeRamMb || spec.diskGb > free.freeDiskGb) {
      throw new DriverError('CAPACITY', 'not enough RAM or disk on this server');
    }

    onProgress(disk.key, disk.progress);
    const name = dnsName('pc-', spec.machineId ?? spec.name);
    await this.run(this.createVmScript(name, spec, parent), 30 * 60_000);
    try {
      onProgress(boot.key, boot.progress);
      await this.run(`Start-VM -Name ${this.vmName(name)}`);
      const ip = await this.waitForBoot(name);

      onProgress(user.key, user.progress);
      if (spec.userEmail) {
        await this.run(
          this.guest(
            'param($exe, $email, $name) & $exe add-user --email $email --name $name; if ($LASTEXITCODE -ne 0) { throw "connector exit code $LASTEXITCODE" }',
            [this.o.connectorPath, spec.userEmail, spec.userName ?? spec.userEmail],
            name,
          ),
        );
      }
      return { externalRef: name, ...(ip ? { ip } : {}) };
    } catch (e) {
      await this.delete(name).catch(() => undefined);
      throw e;
    }
  }

  /** Waits for the Heartbeat integration service and an IPv4 address. */
  async waitForBoot(name: string): Promise<string | null> {
    const deadline = Date.now() + this.o.bootTimeoutMs;
    const n = this.vmName(name);
    for (;;) {
      const out = await this.run(
        `$hb = (Get-VMIntegrationService -VMName ${n} -Name 'Heartbeat').PrimaryStatusDescription; ` +
          `[pscustomobject]@{ heartbeat = "$hb"; ips = @((Get-VMNetworkAdapter -VMName ${n}).IPAddresses) } | ConvertTo-Json -Compress`,
      );
      const st = JSON.parse(out) as { heartbeat: string; ips: string[] | string | null };
      const ips = Array.isArray(st.ips) ? st.ips : st.ips ? [st.ips] : [];
      const ip = ips.find((a) => /^\d+\.\d+\.\d+\.\d+$/.test(a) && !a.startsWith('169.254.')) ?? null;
      if (st.heartbeat === 'OK' && ip) return ip;
      if (Date.now() > deadline) {
        if (st.heartbeat === 'OK') return null;
        throw new DriverError('TIMEOUT', 'the machine did not report back after boot');
      }
      await sleep(this.o.pollMs);
    }
  }

  async start(ref: string) {
    await this.run(`Start-VM -Name ${this.vmName(ref)}`);
  }

  async stop(ref: string) {
    await this.run(`Stop-VM -Name ${this.vmName(ref)} -Force`);
  }

  async restart(ref: string) {
    await this.run(`Restart-VM -Name ${this.vmName(ref)} -Force`);
  }

  resizeScript(ref: string, size: { vcpu: number; ramMb: number; diskGb: number }): string {
    const n = this.vmName(ref);
    const bytes = psInt(size.diskGb * GB);
    return [
      `$vm = Get-VM -Name ${n}; $wasRunning = $vm.State -eq 'Running'`,
      `if ($wasRunning) { Stop-VM -Name ${n} -Force }`,
      `Set-VMProcessor -VMName ${n} -Count ${psInt(size.vcpu)}`,
      `Set-VMMemory -VMName ${n} -StartupBytes ${psInt(size.ramMb * MB)}`,
      `$disk = (Get-VMHardDiskDrive -VMName ${n} | Select-Object -First 1).Path`,
      `$v = Get-VHD -Path $disk; if ($v.Size -gt ${bytes}) { throw 'disks can only grow' } elseif ($v.Size -lt ${bytes}) { Resize-VHD -Path $disk -SizeBytes ${bytes} }`,
      `if ($wasRunning) { Start-VM -Name ${n} }`,
    ].join('\n');
  }

  async resize(ref: string, size: { vcpu: number; ramMb: number; diskGb: number }) {
    try {
      await this.run(this.resizeScript(ref, size), 15 * 60_000);
    } catch (e) {
      if (e instanceof DriverError && /only grow/.test(e.message))
        throw new DriverError('INVALID', 'disks can only grow');
      throw e;
    }
  }

  deleteScript(ref: string): string {
    const n = this.vmName(ref);
    return [
      `$vm = Get-VM -Name ${n} -ErrorAction SilentlyContinue`,
      `if ($vm) {`,
      `  if ($vm.State -ne 'Off') { Stop-VM -Name ${n} -TurnOff -Force }`,
      `  $disks = @(Get-VMHardDiskDrive -VMName ${n} | ForEach-Object { $_.Path })`,
      `  Get-VMSnapshot -VMName ${n} | Remove-VMSnapshot`,
      `  Remove-VM -Name ${n} -Force`,
      `  foreach ($d in $disks) { Remove-Item -LiteralPath $d -Force -ErrorAction SilentlyContinue }`,
      `}`,
    ].join('\n');
  }

  async delete(ref: string) {
    await this.run(this.deleteScript(ref), 15 * 60_000);
  }

  backupScript(ref: string, stamp: string, offsite: boolean): string {
    const n = this.vmName(ref);
    const snap = psQuote(`pc-backup-${stamp}`);
    const dest = psQuote(path.win32.join(this.o.backupPath, offsite ? 'offsite' : 'local', ref, stamp));
    return [
      `Checkpoint-VM -Name ${n} -SnapshotName ${snap}`,
      `try {`,
      `  Export-VM -Name ${n} -Path ${dest}`,
      `} finally {`,
      `  Get-VMSnapshot -VMName ${n} -Name ${snap} -ErrorAction SilentlyContinue | Remove-VMSnapshot`,
      `}`,
      `$size = (Get-ChildItem -LiteralPath ${dest} -Recurse -File | Measure-Object -Property Length -Sum).Sum`,
      `[pscustomobject]@{ sizeBytes = [int64]$size; location = ${dest} } | ConvertTo-Json -Compress`,
    ].join('\n');
  }

  async backup(ref: string, opts: { offsite: boolean }): Promise<BackupResult> {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const out = await this.run(this.backupScript(ref, stamp, opts.offsite), 4 * 60 * 60_000);
    const j = JSON.parse(out) as { sizeBytes: number; location: string };
    return { sizeBytes: Number(j.sizeBytes) || 0, location: j.location };
  }

  // ---------- agent actions ----------
  actionScript(ref: string, tool: ToolName, args: Record<string, unknown>): string {
    const conn = this.o.connectorPath;
    switch (tool) {
      case 'screenshot': {
        const { width, height } = this.o.screenshotSize;
        return [
          this.cimVm(ref),
          '$svc = Get-CimInstance -Namespace root\\virtualization\\v2 -ClassName Msvm_VirtualSystemManagementService',
          "$vssd = Get-CimAssociatedInstance -InputObject $vm -ResultClassName Msvm_VirtualSystemSettingData | Where-Object { $_.VirtualSystemType -eq 'Microsoft:Hyper-V:System:Realized' }",
          `$r = Invoke-CimMethod -InputObject $svc -MethodName GetVirtualSystemThumbnailImage -Arguments @{ TargetSystem = $vssd; WidthPixels = [uint16]${psInt(width)}; HeightPixels = [uint16]${psInt(height)} }`,
          '[Convert]::ToBase64String([byte[]]$r.ImageData)',
        ].join('\n');
      }
      case 'click': {
        const button = args.button === 'right' ? 2 : args.button === 'middle' ? 3 : 1;
        const clicks = args.double ? 2 : 1;
        return [
          this.cimVm(ref),
          '$mouse = Get-CimAssociatedInstance -InputObject $vm -ResultClassName Msvm_SyntheticMouse',
          `Invoke-CimMethod -InputObject $mouse -MethodName SetAbsolutePosition -Arguments @{ horizontalPosition = [int32]${psInt(Number(args.x))}; verticalPosition = [int32]${psInt(Number(args.y))} } | Out-Null`,
          `1..${psInt(clicks)} | ForEach-Object { Invoke-CimMethod -InputObject $mouse -MethodName ClickButton -Arguments @{ buttonIndex = [int32]${psInt(button)} } | Out-Null }`,
        ].join('\n');
      }
      case 'type_text': {
        const text = String(args.text);
        // Msvm_Keyboard.TypeText only handles ASCII; Unicode (e.g. Vietnamese) goes through the connector.
        if (/^[\x20-\x7e\r\n\t]*$/.test(text)) {
          return [
            this.cimVm(ref),
            '$kb = Get-CimAssociatedInstance -InputObject $vm -ResultClassName Msvm_Keyboard',
            `Invoke-CimMethod -InputObject $kb -MethodName TypeText -Arguments @{ asciiText = ${psQuote(text)} } | Out-Null`,
          ].join('\n');
        }
        return this.guest('param($exe, $t) $t | & $exe type --stdin', [conn, text], ref);
      }
      case 'press_keys': {
        const codes = (args.keys as string[]).map(virtualKeyCode);
        return [
          this.cimVm(ref),
          '$kb = Get-CimAssociatedInstance -InputObject $vm -ResultClassName Msvm_Keyboard',
          ...codes.map(
            (c) =>
              `Invoke-CimMethod -InputObject $kb -MethodName PressKey -Arguments @{ keyCode = [int32]${psInt(c)} } | Out-Null`,
          ),
          ...[...codes]
            .reverse()
            .map(
              (c) =>
                `Invoke-CimMethod -InputObject $kb -MethodName ReleaseKey -Arguments @{ keyCode = [int32]${psInt(c)} } | Out-Null`,
            ),
        ].join('\n');
      }
      case 'list_files':
        return this.guest(
          "param($p) Get-ChildItem -LiteralPath $p -Force | ForEach-Object { [pscustomobject]@{ name = $_.Name; type = $(if ($_.PSIsContainer) { 'dir' } else { 'file' }); size = $(if ($_.PSIsContainer) { 0 } else { $_.Length }); modifiedAt = $_.LastWriteTimeUtc.ToString('o') } } | ConvertTo-Json -Compress",
          [String(args.path)],
          ref,
        );
      case 'read_file':
        return this.guest(
          `param($p) $i = Get-Item -LiteralPath $p; if ($i.PSIsContainer) { throw 'not a file' }; if ($i.Length -gt ${psInt(MAX_FILE_CONTENT)}) { throw 'file is larger than 1 MiB' }; [IO.File]::ReadAllText($p)`,
          [String(args.path)],
          ref,
        );
      case 'write_file':
        return this.guest(
          'param($p, $c) [IO.File]::WriteAllText($p, $c, [Text.UTF8Encoding]::new($false)); [Text.Encoding]::UTF8.GetByteCount($c)',
          [String(args.path), String(args.content)],
          ref,
        );
      case 'move_to_trash':
        return this.guest(
          "param($p) Add-Type -AssemblyName Microsoft.VisualBasic; if (Test-Path -LiteralPath $p -PathType Container) { [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($p, 'OnlyErrorDialogs', 'SendToRecycleBin') } else { [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($p, 'OnlyErrorDialogs', 'SendToRecycleBin') }",
          [String(args.path)],
          ref,
        );
      case 'run_command':
        return this.guest(
          "param($c) $o = & cmd.exe /d /c $c 2>&1 | Out-String; [pscustomobject]@{ exitCode = $LASTEXITCODE; stdout = $o; stderr = '' } | ConvertTo-Json -Compress",
          [String(args.command)],
          ref,
        );
      case 'open_url':
        return this.guest('param($exe, $u) & $exe open-url $u', [conn, String(args.url)], ref);
      default:
        throw new DriverError('UNSUPPORTED', `unknown tool ${String(tool)}`);
    }
  }

  async action(ref: string, tool: ToolName, args: Record<string, unknown>): Promise<unknown> {
    const timeout = tool === 'run_command' ? (Number(args.timeoutSec) || 30) * 1000 + 5000 : 60_000;
    const raw = await this.run(this.actionScript(ref, tool, args), timeout, { raw: true });
    const out = tool === 'read_file' ? raw.replace(/\r?\n$/, '') : raw.trim();
    switch (tool) {
      case 'screenshot': {
        const { width, height } = this.o.screenshotSize;
        const img = Buffer.from(out, 'base64');
        if (img.length !== width * height * 2) throw new DriverError('BACKEND', 'unexpected thumbnail size');
        return {
          mimeType: 'image/png',
          width,
          height,
          data: encodePng(width, height, rgb565ToRgb(img)).toString('base64'),
        };
      }
      case 'click':
        return { clicked: { x: args.x, y: args.y, button: args.button ?? 'left' } };
      case 'type_text':
        return { typed: String(args.text).length };
      case 'press_keys':
        return { pressed: args.keys };
      case 'list_files':
        return { path: args.path, entries: jsonArray(out) };
      case 'read_file':
        return { path: args.path, content: out, size: Buffer.byteLength(out) };
      case 'write_file':
        return { path: args.path, bytes: Number(out) || Buffer.byteLength(String(args.content)) };
      case 'move_to_trash':
        return { path: args.path, trashed: true };
      case 'run_command':
        return JSON.parse(out);
      case 'open_url':
        return { opened: args.url };
      default:
        return out;
    }
  }
}

export const defaultHyperVDataRoot = () =>
  path.win32.join(process.env.ProgramData ?? 'C:\\ProgramData', 'PrivateCompute');
export const isWindowsHost = () => os.platform() === 'win32';
