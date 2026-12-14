# Stops and removes the four sApps services. Run from an ADMIN PowerShell.
#   cd C:\Users\foli4\sApps-realnet\packages\seednode\deploy\windows
#   .\uninstall-services.ps1
# Keeps your config, keys, logs and the stored passphrase. Add -RemoveSecrets to delete the stored passphrase file too.
param(
  [string]$PrivateDir = 'C:\sapps-realnet',
  [switch]$RemoveSecrets
)
if (-not ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { Write-Error 'Run this from an Administrator PowerShell.'; exit 1 }
$nssm = (Get-Command nssm.exe -ErrorAction SilentlyContinue).Source
if (-not $nssm) { Write-Error 'nssm.exe not found.'; exit 1 }
foreach ($name in 'sapps-hostd', 'sapps-hub', 'sapps-seednode', 'sapps-tunnel') {
  & $nssm status $name *> $null
  if ($LASTEXITCODE -ne 0) { Write-Host "Not installed: $name"; continue }
  & $nssm stop $name *> $null
  & $nssm remove $name confirm | Out-Null
  Write-Host "Removed: $name"
}
if ($RemoveSecrets) {
  Remove-Item (Join-Path $PrivateDir 'secrets\seednode.pass.dpapi') -Force -ErrorAction SilentlyContinue
  Write-Host 'Removed the stored passphrase.'
}
