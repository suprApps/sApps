# Installs four Windows services with NSSM: sapps-tunnel, sapps-seednode, sapps-hub, sapps-hostd.
# Run from an ADMIN PowerShell. Safe to run again: existing services are updated, not duplicated.
#
#   cd C:\Users\foli4\sApps-realnet\packages\seednode\deploy\windows
#   .\install-services.ps1 -ControllerDid did:key:z6Mk...
#
# Code folder   = -CodeDir    (the git checkout; default C:\Users\foli4\sApps-realnet)
# Private folder = -PrivateDir (seednode.json, realnet-hub.json, logs, secrets; default C:\sapps-realnet). Never in git.
param(
  [string]$CodeDir = 'C:\Users\foli4\sApps-realnet',
  [string]$PrivateDir = 'C:\sapps-realnet',
  [string]$TunnelName = 'sapps-seed',
  # cloudflared config of the tunnel. Default: the one in the signed-in user's profile. A service runs as SYSTEM, so it needs this full path.
  [string]$TunnelConfig = (Join-Path $env:USERPROFILE '.cloudflared\config.yml'),
  # DID of the bot's controller key (`realnet.ts did --key-file .realnet/control.key.json`). Needed only when hostd.json does not exist yet.
  [string]$ControllerDid = '',
  # Flags after `hub --config <realnet-hub.json>`. Match what start-realnet.bat uses.
  [string]$HubFlags = '--turn',
  [switch]$ResetPassphrase
)
$ErrorActionPreference = 'Stop'

function Fail($m) { Write-Error $m; exit 1 }
if (-not ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { Fail 'Run this from an Administrator PowerShell.' }
foreach ($p in @($CodeDir, $PrivateDir, $TunnelConfig)) { if ($p -match '\s') { Fail "No spaces allowed in paths (got '$p'). Move the folder or pass another path." } }

$nssm = (Get-Command nssm.exe -ErrorAction SilentlyContinue).Source
if (-not $nssm) { Fail 'nssm.exe not found. Install it: winget install NSSM.NSSM  (then open a NEW admin PowerShell).' }
$node = (Get-Command node.exe -ErrorAction SilentlyContinue).Source
if (-not $node) { Fail 'node.exe not found on PATH.' }
$cloudflared = (Get-Command cloudflared.exe -ErrorAction SilentlyContinue).Source
if (-not $cloudflared) { Fail 'cloudflared.exe not found on PATH.' }
$core = Join-Path $CodeDir 'packages\p2p-core'
$seedDir = Join-Path $CodeDir 'packages\seednode'
foreach ($p in @($core, $seedDir, (Join-Path $PrivateDir 'seednode.json'), (Join-Path $PrivateDir 'realnet-hub.json'), $TunnelConfig)) { if (-not (Test-Path $p)) { Fail "Missing: $p" } }
if (-not (Test-Path (Join-Path $core 'node_modules\.bin\tsx.cmd'))) { Fail "Run 'pnpm.cmd install' in $CodeDir first." }

$logs = Join-Path $PrivateDir 'logs'
$secrets = Join-Path $PrivateDir 'secrets'
New-Item -ItemType Directory -Force $logs, $secrets | Out-Null

# 1. Seednode passphrase: typed here, stored DPAPI-protected (machine scope) in a file only SYSTEM and Administrators can read.
$passFile = Join-Path $secrets 'seednode.pass.dpapi'
if ($ResetPassphrase -or -not (Test-Path $passFile)) {
  Add-Type -AssemblyName System.Security
  $sec = Read-Host 'Seednode keystore passphrase (typed here, never saved in plain text)' -AsSecureString
  $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec)
  try { $plain = [Text.Encoding]::UTF8.GetBytes([Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr)) } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr) }
  if ($plain.Length -eq 0) { Fail 'Empty passphrase.' }
  $blob = [Security.Cryptography.ProtectedData]::Protect($plain, $null, [Security.Cryptography.DataProtectionScope]::LocalMachine)
  [IO.File]::WriteAllBytes($passFile, $blob)
  [Array]::Clear($plain, 0, $plain.Length)
  icacls $secrets /inheritance:r /grant:r '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' | Out-Null
  Write-Host "Passphrase stored: $passFile"
}

# 2. hostd.json (only when missing): copies the Seednode address from realnet-hub.json.
$hostdJson = Join-Path $PrivateDir 'hostd.json'
if (-not (Test-Path $hostdJson)) {
  if ($ControllerDid -notmatch '^did:key:') { Fail 'hostd.json does not exist yet: pass -ControllerDid did:key:...' }
  $hub = Get-Content (Join-Path $PrivateDir 'realnet-hub.json') -Raw | ConvertFrom-Json
  $cfg = [ordered]@{
    network = $hub.network
    controlAllow = @($ControllerDid)
    statusAllow = @($ControllerDid)
    services = [ordered]@{ hub = 'sapps-hub'; seednode = 'sapps-seednode' }
    platform = 'windows'
    auditFile = 'logs\hostd-audit.jsonl'
    keyFile = 'hostd.key.json'
  }
  [IO.File]::WriteAllText($hostdJson, ($cfg | ConvertTo-Json -Depth 20), (New-Object Text.UTF8Encoding($false)))
  Write-Host "Wrote $hostdJson"
}

# 3. Services.
function Install-Svc([string]$Name, [string]$Exe, [string]$Params, [string]$Dir, [string]$Desc) {
  & $nssm status $Name *> $null
  if ($LASTEXITCODE -ne 0) { & $nssm install $Name $Exe | Out-Null } else { & $nssm set $Name Application $Exe | Out-Null }
  & $nssm set $Name AppParameters $Params | Out-Null
  & $nssm set $Name AppDirectory $Dir | Out-Null
  & $nssm set $Name Description $Desc | Out-Null
  & $nssm set $Name Start SERVICE_AUTO_START | Out-Null
  & $nssm set $Name AppExit Default Restart | Out-Null     # restart when the program exits by itself
  & $nssm set $Name AppRestartDelay 2000 | Out-Null
  & $nssm set $Name AppStopMethodConsole 2000 | Out-Null    # on a service stop: Ctrl+C, then kill the tree after 2 s
  & $nssm set $Name AppStopMethodWindow 0 | Out-Null
  & $nssm set $Name AppStopMethodThreads 0 | Out-Null
  & $nssm set $Name AppStdout (Join-Path $logs "$Name.log") | Out-Null
  & $nssm set $Name AppStderr (Join-Path $logs "$Name.log") | Out-Null
  & $nssm set $Name AppRotateFiles 1 | Out-Null
  & $nssm set $Name AppRotateOnline 1 | Out-Null
  & $nssm set $Name AppRotateBytes 10485760 | Out-Null
  Write-Host "Service ready: $Name"
}
Install-Svc 'sapps-tunnel'   $cloudflared "tunnel --config $TunnelConfig run $TunnelName" (Split-Path $TunnelConfig) 'sApps Cloudflare Tunnel for the Seednode'
# No .ps1 runs and the execution policy is untouched: a Node launcher reads the DPAPI file and starts the Seednode.
Install-Svc 'sapps-seednode' $node "--import tsx scripts/seednodeLaunch.ts --pass-file $passFile --config $(Join-Path $PrivateDir 'seednode.json')" $seedDir 'sApps Seednode (libp2p relay)'
Install-Svc 'sapps-hub'      $node "--import tsx scripts/realnet.ts hub --config $(Join-Path $PrivateDir 'realnet-hub.json') $HubFlags" $core 'sApps Hub (realnet)'
Install-Svc 'sapps-hostd'    $node "--import tsx scripts/hostd.ts --config $hostdJson" $core 'sApps host agent: signed start/stop/restart of the Hub and Seednode services'

# hostd runs as SYSTEM and obeys hostd.json, so only admins may change it. Done on every run.
# SIDs, not names, so it works on any Windows language: SYSTEM, Administrators (full), Users (read only).
icacls $hostdJson /inheritance:r /grant:r '*S-1-5-18:F' '*S-1-5-32-544:F' '*S-1-5-32-545:R' | Out-Null
Write-Host "Locked $hostdJson (SYSTEM + Administrators full, Users read-only)"

# 4. Print the agent's DID (the bot needs it).
Push-Location $core
try { & $node --import tsx scripts/hostd.ts did --config $hostdJson } finally { Pop-Location }

Write-Host ''
Write-Host 'Start them in this order:  Start-Service sapps-tunnel, sapps-seednode, sapps-hub, sapps-hostd'
Write-Host "Logs: $logs"
