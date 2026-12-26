/** PowerShell run inside Windows virtual computers, by the QEMU guest agent (Proxmox) or PowerShell Direct (Hyper-V). */

/** Standard input: {"username","password"}. Creates the account or gives it this password, and turns Remote Desktop on. */
export const windowsAccountScript = `$ErrorActionPreference = 'Stop'
$a = [Console]::In.ReadToEnd() | ConvertFrom-Json
$password = ConvertTo-SecureString $a.password -AsPlainText -Force
if (Get-LocalUser -Name $a.username -ErrorAction SilentlyContinue) { Set-LocalUser -Name $a.username -Password $password -PasswordNeverExpires $true }
else { New-LocalUser -Name $a.username -Password $password -PasswordNeverExpires -AccountNeverExpires | Out-Null }
foreach ($sid in 'S-1-5-32-545', 'S-1-5-32-555') { Add-LocalGroupMember -SID $sid -Member $a.username -ErrorAction SilentlyContinue }
Set-ItemProperty 'HKLM:\\SYSTEM\\CurrentControlSet\\Control\\Terminal Server' fDenyTSConnections 0
Enable-NetFirewallRule -Group '@FirewallAPI.dll,-28752'`;

/**
 * Standard input: base64 of {"file","path","folderName"}. Unpacks the archive next to where the item was, on the drive
 * that has that folder, and answers with base64 of the result.
 */
export const windowsUnpackScript = `$ErrorActionPreference = 'Stop'
$q = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd())) | ConvertFrom-Json
$tar = "$($q.file).tar"
try {
  [IO.File]::WriteAllBytes($tar, [Convert]::FromBase64String([IO.File]::ReadAllText($q.file)))
  $item = $q.path.Replace('/', '\\')
  $drive = Get-PSDrive -PSProvider FileSystem | Where-Object { Test-Path -LiteralPath (Join-Path $_.Root (Split-Path $item)) } | Select-Object -First 1
  if (-not $drive) { throw 'the folder this was in no longer exists' }
  $parent = Join-Path $drive.Root (Split-Path $item)
  $folder = Join-Path $parent $q.folderName; $n = 2
  while (Test-Path -LiteralPath $folder) { $folder = Join-Path $parent "$($q.folderName) ($n)"; $n++ }
  New-Item -ItemType Directory -Path $folder | Out-Null
  & tar.exe -xf $tar -C $folder
  if ($LASTEXITCODE -ne 0) { throw 'the archive could not be unpacked' }
  $files = @(Get-ChildItem -LiteralPath $folder -Recurse -File -Force)
  $r = @{ restoredTo = (Join-Path $folder (Split-Path $item -Leaf)); bytes = [long]($files | Measure-Object Length -Sum).Sum; items = $files.Count }
  [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes(($r | ConvertTo-Json -Compress)))
} finally { Remove-Item -LiteralPath $tar, $q.file -Force -ErrorAction SilentlyContinue }`;
