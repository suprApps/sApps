# Started by the sapps-seednode service (NSSM). Reads the DPAPI-protected passphrase, puts it in THIS process's
# environment only, and runs the Seednode. The passphrase is never on a command line, in a script or in the service registry.
param(
  [Parameter(Mandatory)][string]$CodeDir,
  [Parameter(Mandatory)][string]$PrivateDir,
  [Parameter(Mandatory)][string]$NodeExe
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Security
$blob = [IO.File]::ReadAllBytes((Join-Path $PrivateDir 'secrets\seednode.pass.dpapi'))
$plain = [Security.Cryptography.ProtectedData]::Unprotect($blob, $null, [Security.Cryptography.DataProtectionScope]::LocalMachine)
$env:SAPPS_KS_PASS = [Text.Encoding]::UTF8.GetString($plain)
[Array]::Clear($plain, 0, $plain.Length)
Set-Location (Join-Path $CodeDir 'packages\seednode')
& $NodeExe --import tsx src/cli.ts --config (Join-Path $PrivateDir 'seednode.json')
exit $LASTEXITCODE
