<#
.SYNOPSIS
  Private Compute — host agent installer for Windows Server with Hyper-V.

.DESCRIPTION
  From an elevated Windows PowerShell 5.1 prompt:

    iwr https://<gateway>/install/win -UseBasicParsing | iex; Install-PcHost -Code PCR-XXXX-XXXX-XXXX

  or, with the file:

    powershell -ExecutionPolicy Bypass -File install-host-agent.ps1 -Code PCR-XXXX-XXXX-XXXX

  Steps (idempotent, safe to re-run for upgrades):
    1. installs a pinned Node.js 22 runtime in "%ProgramFiles%\PrivateCompute\node" (SHA-256 verified, nodejs.org);
    2. downloads the single-file agent from the gateway (/downloads/pc-host.mjs, SHA-256 verified);
    3. restricts "%ProgramData%\PrivateCompute" (configuration + host token) to SYSTEM and Administrators;
    4. registers this server with the one-time code;
    5. installs the Windows service "pc-host" (a small native service wrapper compiled on this machine with
       the .NET Framework — no NSSM or third-party binaries), automatic delayed start, restart on failure.

  Uninstall: Uninstall-PcHost [-Purge]
#>
param(
  [string]$Server = $env:PC_SERVER,
  [string]$Code = $env:PC_CODE,
  [ValidateSet('hyperv', 'mock')][string]$Platform = 'hyperv',
  [string]$Name = $env:COMPUTERNAME,
  [string]$NodeVersion = '22.23.5',
  [switch]$Uninstall,
  [switch]$Purge
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$script:PcDefaultServer = '__PC_DEFAULT_SERVER__'
$script:InstallDir = Join-Path $env:ProgramFiles 'PrivateCompute'
$script:DataDir = Join-Path $env:ProgramData 'PrivateCompute'
$script:ConfigPath = Join-Path $script:DataDir 'pc-host.json'
$script:ServiceName = 'pc-host'

function Write-Step([string]$Text) { Write-Host "`n==> $Text" -ForegroundColor Cyan }

function Assert-Admin {
  $principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
  if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw 'Run this from an elevated PowerShell (Run as administrator).'
  }
}

function Get-VerifiedDownload([string]$Url, [string]$OutFile, [string]$ExpectedSha256) {
  Invoke-WebRequest -Uri $Url -OutFile $OutFile -UseBasicParsing
  $actual = (Get-FileHash -Algorithm SHA256 -LiteralPath $OutFile).Hash.ToLowerInvariant()
  if ($actual -ne $ExpectedSha256.ToLowerInvariant()) { throw "Checksum mismatch for $Url" }
}

function Set-MachineEnv([string]$Key, [string]$Value) {
  [Environment]::SetEnvironmentVariable($Key, $Value, 'Machine')
  Set-Item -Path "Env:$Key" -Value $Value
}

$script:ServiceSource = @'
using System;
using System.Diagnostics;
using System.IO;
using System.ServiceProcess;
using System.Threading;

// Native Windows service that supervises "node pc-host.mjs run": restarts it with backoff and asks it
// to stop gracefully (writes "stop" on stdin; PC_STOP_ON_STDIN=1) before killing it.
public class PcHostService : ServiceBase {
  private Process child;
  private volatile bool stopping;
  private Thread loop;
  private string dir;
  private string logPath;
  private static readonly object Gate = new object();

  public PcHostService() { ServiceName = "pc-host"; CanStop = true; CanShutdown = true; AutoLog = true; }

  protected override void OnStart(string[] args) {
    dir = AppDomain.CurrentDomain.BaseDirectory;
    logPath = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData), "PrivateCompute\\pc-host.log");
    loop = new Thread(Run);
    loop.IsBackground = true;
    loop.Start();
  }

  private void Run() {
    int delay = 1000;
    while (!stopping) {
      DateTime started = DateTime.UtcNow;
      try {
        ProcessStartInfo psi = new ProcessStartInfo(Path.Combine(dir, "node\\node.exe"), "\"" + Path.Combine(dir, "pc-host.mjs") + "\" run");
        psi.UseShellExecute = false;
        psi.CreateNoWindow = true;
        psi.RedirectStandardInput = true;
        psi.RedirectStandardOutput = true;
        psi.RedirectStandardError = true;
        psi.WorkingDirectory = dir;
        psi.EnvironmentVariables["PC_STOP_ON_STDIN"] = "1";
        child = Process.Start(psi);
        child.OutputDataReceived += (s, e) => Append(e.Data);
        child.ErrorDataReceived += (s, e) => Append(e.Data);
        child.BeginOutputReadLine();
        child.BeginErrorReadLine();
        child.WaitForExit();
        Append("{\"level\":\"warn\",\"msg\":\"pc-host exited\",\"code\":" + child.ExitCode + "}");
      } catch (Exception ex) {
        Append("{\"level\":\"error\",\"msg\":\"service could not start pc-host\",\"error\":\"" + ex.Message.Replace("\"", "'") + "\"}");
      }
      if (stopping) break;
      if ((DateTime.UtcNow - started).TotalSeconds > 60) delay = 1000;
      Thread.Sleep(delay);
      delay = Math.Min(delay * 2, 30000);
    }
  }

  private void Append(string line) {
    if (line == null) return;
    lock (Gate) {
      try {
        FileInfo fi = new FileInfo(logPath);
        if (fi.Exists && fi.Length > 10 * 1024 * 1024) {
          string old = logPath + ".1";
          if (File.Exists(old)) File.Delete(old);
          File.Move(logPath, old);
        }
        File.AppendAllText(logPath, line + Environment.NewLine);
      } catch { }
    }
  }

  protected override void OnStop() {
    stopping = true;
    RequestAdditionalTime(30000);
    try {
      if (child != null && !child.HasExited) {
        child.StandardInput.WriteLine("stop");
        child.StandardInput.Close();
        if (!child.WaitForExit(25000)) child.Kill();
      }
    } catch { }
  }

  protected override void OnShutdown() { OnStop(); }

  public static void Main() { ServiceBase.Run(new PcHostService()); }
}
'@

function Install-PcHost {
  [CmdletBinding()]
  param(
    [string]$Server = $env:PC_SERVER,
    [string]$Code = $env:PC_CODE,
    [ValidateSet('hyperv', 'mock')][string]$Platform = 'hyperv',
    [string]$Name = $env:COMPUTERNAME,
    [string]$NodeVersion = '22.23.5'
  )
  Assert-Admin
  if ($PSVersionTable.PSEdition -ne 'Desktop') {
    throw 'Use Windows PowerShell 5.1 (powershell.exe): the service wrapper is compiled with the .NET Framework.'
  }
  if (-not $Server) { $Server = $script:PcDefaultServer }
  if ($Server -like '__PC_DEFAULT*') { throw 'Pass -Server https://<your gateway>' }
  if ($Server -notmatch '^https?://[A-Za-z0-9.\-:\[\]]+(/[A-Za-z0-9._~\-/]*)?$') { throw "Invalid -Server URL: $Server" }
  $Server = $Server.TrimEnd('/')
  if ($Platform -eq 'hyperv' -and -not (Get-Command New-VM -ErrorAction SilentlyContinue)) {
    throw 'Hyper-V is not installed. Run: Install-WindowsFeature -Name Hyper-V -IncludeManagementTools -Restart'
  }
  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

  $tmp = Join-Path ([IO.Path]::GetTempPath()) ("pc-host-" + [Guid]::NewGuid().ToString('N'))
  New-Item -ItemType Directory -Path $tmp | Out-Null
  try {
    Write-Step 'Preparing folders'
    New-Item -ItemType Directory -Force -Path $script:InstallDir, $script:DataDir | Out-Null
    # Configuration holds the host token: SYSTEM (S-1-5-18) and Administrators (S-1-5-32-544) only.
    & icacls.exe $script:DataDir /inheritance:r /grant:r '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'Could not restrict permissions on the data folder' }

    $svc = Get-Service -Name $script:ServiceName -ErrorAction SilentlyContinue
    if ($svc -and $svc.Status -ne 'Stopped') { Stop-Service -Name $script:ServiceName -Force }

    $nodeExe = Join-Path $script:InstallDir 'node\node.exe'
    $haveNode = (Test-Path $nodeExe) -and ((& $nodeExe -v) -eq "v$NodeVersion")
    if (-not $haveNode) {
      Write-Step "Installing Node.js $NodeVersion"
      $zipName = "node-v$NodeVersion-win-x64.zip"
      $sums = (Invoke-WebRequest -Uri "https://nodejs.org/dist/v$NodeVersion/SHASUMS256.txt" -UseBasicParsing).Content
      $line = ($sums -split "`n") | Where-Object { $_ -match "\s$([regex]::Escape($zipName))$" } | Select-Object -First 1
      if (-not $line) { throw "No checksum published for $zipName" }
      $zip = Join-Path $tmp $zipName
      Get-VerifiedDownload "https://nodejs.org/dist/v$NodeVersion/$zipName" $zip ($line -split '\s+')[0]
      Expand-Archive -LiteralPath $zip -DestinationPath $tmp -Force
      $nodeDir = Join-Path $script:InstallDir 'node'
      if (Test-Path $nodeDir) { Remove-Item -Recurse -Force $nodeDir }
      Move-Item -LiteralPath (Join-Path $tmp "node-v$NodeVersion-win-x64") -Destination $nodeDir
    }

    Write-Step "Downloading the host agent from $Server"
    $expected = ((Invoke-WebRequest -Uri "$Server/downloads/pc-host.mjs.sha256" -UseBasicParsing).Content -split '\s+')[0]
    $bundle = Join-Path $tmp 'pc-host.mjs'
    Get-VerifiedDownload "$Server/downloads/pc-host.mjs" $bundle $expected
    Copy-Item -LiteralPath $bundle -Destination (Join-Path $script:InstallDir 'pc-host.mjs') -Force

    Set-Content -LiteralPath (Join-Path $script:InstallDir 'pc-host.cmd') -Encoding ASCII -Value "@echo off`r`n`"%~dp0node\node.exe`" `"%~dp0pc-host.mjs`" %*"
    Set-MachineEnv 'PC_SERVER' $Server
    Set-MachineEnv 'PC_PLATFORM' $Platform
    Set-MachineEnv 'PC_HOST_CONFIG' $script:ConfigPath
    $machinePath = [Environment]::GetEnvironmentVariable('Path', 'Machine')
    if (($machinePath -split ';') -notcontains $script:InstallDir) {
      [Environment]::SetEnvironmentVariable('Path', "$machinePath;$($script:InstallDir)", 'Machine')
    }
    if (($env:Path -split ';') -notcontains $script:InstallDir) { $env:Path = "$env:Path;$($script:InstallDir)" }
    $pcHost = Join-Path $script:InstallDir 'pc-host.cmd'
    Write-Host ("Installed pc-host " + (& $pcHost version))

    Write-Step 'Installing the pc-host service'
    $serviceExe = Join-Path $script:InstallDir 'pc-host-service.exe'
    Add-Type -TypeDefinition $script:ServiceSource -ReferencedAssemblies 'System.ServiceProcess' -OutputAssembly $serviceExe -OutputType ConsoleApplication
    if (-not (Get-Service -Name $script:ServiceName -ErrorAction SilentlyContinue)) {
      New-Service -Name $script:ServiceName -BinaryPathName "`"$serviceExe`"" -DisplayName 'compute.kong.ltd host agent' `
        -Description 'Connects this Hyper-V server to compute.kong.ltd.' -StartupType Automatic | Out-Null
    }
    & sc.exe config $script:ServiceName start= delayed-auto | Out-Null
    & sc.exe failure $script:ServiceName reset= 86400 actions= restart/5000/restart/10000/restart/30000 | Out-Null

    if ($Code) {
      Write-Step 'Registering this server'
      $regArgs = @('register', '--code', $Code, '--platform', $Platform, '--server', $Server, '--config', $script:ConfigPath, '--name', $Name)
      if ($Platform -eq 'mock') { $regArgs += @('--data-dir', (Join-Path $script:DataDir 'mock')) }
      & $pcHost @regArgs
      if ($LASTEXITCODE -ne 0) { throw 'Registration failed (see the message above).' }
    } elseif (Test-Path $script:ConfigPath) {
      Write-Host "Already registered ($($script:ConfigPath))."
    }

    if (Test-Path $script:ConfigPath) {
      Start-Service -Name $script:ServiceName
      Write-Step 'Done'
      Write-Host 'This server is connected. It appears as Online in Servers within a few seconds.'
      Write-Host "Logs: $(Join-Path $script:DataDir 'pc-host.log')"
    } else {
      Write-Step 'Installed'
      Write-Host 'Next: pc-host register --code PCR-XXXX-XXXX-XXXX ; Start-Service pc-host'
    }
    Write-Host ''
    Write-Host 'For AI agent file actions through PowerShell Direct, save a guest administrator credential for the'
    Write-Host "service account once: see deploy/README.md (guest-credential.xml in $($script:DataDir))."
  } finally {
    Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue
  }
}

function Uninstall-PcHost {
  [CmdletBinding()]
  param([switch]$Purge)
  Assert-Admin
  $svc = Get-Service -Name $script:ServiceName -ErrorAction SilentlyContinue
  if ($svc) {
    if ($svc.Status -ne 'Stopped') { Stop-Service -Name $script:ServiceName -Force }
    & sc.exe delete $script:ServiceName | Out-Null
  }
  if (Test-Path $script:InstallDir) { Remove-Item -Recurse -Force $script:InstallDir }
  foreach ($k in 'PC_SERVER', 'PC_PLATFORM', 'PC_HOST_CONFIG') { [Environment]::SetEnvironmentVariable($k, $null, 'Machine') }
  $machinePath = [Environment]::GetEnvironmentVariable('Path', 'Machine')
  [Environment]::SetEnvironmentVariable('Path', (($machinePath -split ';') | Where-Object { $_ -and $_ -ne $script:InstallDir }) -join ';', 'Machine')
  if ($Purge -and (Test-Path $script:DataDir)) {
    Remove-Item -Recurse -Force $script:DataDir
    Write-Host 'Configuration removed. Remove the server in the admin console (Servers) as well.'
  } else {
    Write-Host "Configuration kept in $($script:DataDir) (use -Purge to remove it)."
  }
}

# Run directly when invoked as a file (or when PC_CODE is set for `iwr … | iex`).
if ($Uninstall) {
  Uninstall-PcHost -Purge:$Purge
} elseif ($PSCommandPath -or $env:PC_CODE) {
  Install-PcHost -Server $Server -Code $Code -Platform $Platform -Name $Name -NodeVersion $NodeVersion
}
