# Run the Hub and Seednode as Windows services, and restart them from the bot (milestone kf9a74d27)

Goal: the bot sends a signed `restart` for the Hub, then for the Seednode, three times each. Each service must be healthy again in under 30 s.

```
bot (control CLI) --signed command--> Seednode relay --> sapps-hostd --sc.exe--> sapps-hub / sapps-seednode
```

`sapps-hostd` is a small separate service. It is not the Hub and not the Seednode, so restarting them does not stop it. It answers "done" first and restarts a moment later, because a Seednode restart cuts the link the answer travels on.

Four services (NSSM wraps each program):

| Service | Runs | Starts on boot | Restarts itself on exit |
|---|---|---|---|
| `sapps-tunnel` | `cloudflared tunnel run sapps-seed` | yes | yes |
| `sapps-seednode` | the Seednode | yes | yes |
| `sapps-hub` | `realnet.ts hub` | yes | yes |
| `sapps-hostd` | `hostd.ts` (the agent) | yes | yes |

Folders:
- **Code folder** `C:\Users\foli4\sApps-realnet` (git checkout, safe to share).
- **Private folder** `C:\sapps-realnet` (configs, keys, logs, the stored passphrase; never in git).

Secrets: the Seednode passphrase is typed once into the install script. It is saved in `C:\sapps-realnet\secrets\seednode.pass.dpapi`, encrypted with Windows DPAPI (machine scope). Only SYSTEM and Administrators can read that folder. It is not in any script, in git, on a command line or in the service registry. The TURN key stays in `packages\p2p-core\.env`. The tunnel credentials stay in `%USERPROFILE%\.cloudflared`.

## 1. Get this code into the code folder

Admin is not needed for this step. In a normal PowerShell:

```powershell
cd C:\Users\foli4\sApps-realnet
git fetch origin master
git checkout --detach origin/master
pnpm.cmd install
pnpm.cmd -F @sapps/p2p-core build
```

## 2. Make the bot's controller key and allow it

```powershell
cd C:\Users\foli4\sApps-realnet\packages\p2p-core
pnpm.cmd exec tsx scripts/realnet.ts did --key-file .realnet/control.key.json
```

It prints `did:key:z6Mk...`. This is the controller DID. The key file is in `.realnet\` (gitignored).

Add that DID to `clientAllow` in `C:\sapps-realnet\realnet-hub.json` (the bot signs in to the Hub with it to test health). The agent's own allowlist is filled in by step 4.

## 3. Install the tools

```powershell
winget install NSSM.NSSM
```

Then open a NEW admin PowerShell (so `nssm` is on PATH). `cloudflared` must already be installed.

## 4. Install the services (admin PowerShell)

Close any hand-started Hub, Seednode, `cloudflared` and `start-realnet.bat` windows first.

```powershell
cd C:\Users\foli4\sApps-realnet\packages\seednode\deploy\windows
.\install-services.ps1 -ControllerDid did:key:z6Mk...the-controller-DID-from-step-2
```

**Execution policy.** `install-services.ps1` is a script file, so your execution policy applies to it. Check it first:

```powershell
Get-ExecutionPolicy -List
```

If local scripts are blocked, that is your setting and your choice. This guide does not work around it. You have two options:

1. Allow local scripts for this one admin window only. It ends when you close the window and changes nothing else:
   ```powershell
   Set-ExecutionPolicy -Scope Process -ExecutionPolicy RemoteSigned
   ```
2. Keep the policy as it is and run the steps by hand (next section).

Nothing here changes the policy for you. The services themselves run no `.ps1` file: the Seednode service runs `node scripts/seednodeLaunch.ts`, which reads the passphrase file with `powershell.exe -NoProfile -NonInteractive -Command` and gives it to the Seednode process only. It is never printed or logged.

It asks for the Seednode passphrase (hidden). It writes `C:\sapps-realnet\hostd.json` (copying the Seednode address from `realnet-hub.json`), installs the four services, and prints the agent's DID (`{"stage":"did","did":"did:key:..."}`). Write that down: it is the `--host-did`.

Check `-HubFlags`: the script starts the Hub as `realnet.ts hub --config C:\sapps-realnet\realnet-hub.json --turn`. If `start-realnet.bat` uses other flags, pass them: `-HubFlags "--turn --debug-ice"`. The Hub key is `packages\p2p-core\.realnet\hub.key.json`, the same file as when you started it by hand.

Re-running the script is safe. To change the passphrase add `-ResetPassphrase`.

### Doing step 4 by hand (no script)

Admin PowerShell. Paths must have no spaces. `<node>` and `<cloudflared>` are the full paths from `(Get-Command node.exe).Source` and `(Get-Command cloudflared.exe).Source`. For each service the script runs `nssm install <name> <program>`, then `nssm set` for the settings below.

```powershell
New-Item -ItemType Directory -Force C:\sapps-realnet\logs, C:\sapps-realnet\secrets

# Passphrase, stored DPAPI-protected (machine scope), readable by SYSTEM and Administrators only
Add-Type -AssemblyName System.Security
$sec = Read-Host 'Seednode passphrase' -AsSecureString
$plain = [Text.Encoding]::UTF8.GetBytes([Runtime.InteropServices.Marshal]::PtrToStringBSTR([Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec)))
[IO.File]::WriteAllBytes('C:\sapps-realnet\secrets\seednode.pass.dpapi', [Security.Cryptography.ProtectedData]::Protect($plain, $null, 'LocalMachine'))
icacls C:\sapps-realnet\secrets /inheritance:r /grant:r '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F'

# hostd.json: copy hostd.example.json to C:\sapps-realnet\hostd.json and fill in the Seednode address and controller DID, then lock it
icacls C:\sapps-realnet\hostd.json /inheritance:r /grant:r '*S-1-5-18:F' '*S-1-5-32-544:F' '*S-1-5-32-545:R'

# The four services (program and parameters)
nssm install sapps-tunnel   <cloudflared>
nssm set sapps-tunnel   AppParameters "tunnel --config C:\Users\foli4\.cloudflared\config.yml run sapps-seed"
nssm set sapps-tunnel   AppDirectory C:\Users\foli4\.cloudflared
nssm install sapps-seednode <node>
nssm set sapps-seednode AppParameters "--import tsx scripts/seednodeLaunch.ts --pass-file C:\sapps-realnet\secrets\seednode.pass.dpapi --config C:\sapps-realnet\seednode.json"
nssm set sapps-seednode AppDirectory C:\Users\foli4\sApps-realnet\packages\seednode
nssm install sapps-hub      <node>
nssm set sapps-hub      AppParameters "--import tsx scripts/realnet.ts hub --config C:\sapps-realnet\realnet-hub.json --turn"
nssm set sapps-hub      AppDirectory C:\Users\foli4\sApps-realnet\packages\p2p-core
nssm install sapps-hostd    <node>
nssm set sapps-hostd    AppParameters "--import tsx scripts/hostd.ts --config C:\sapps-realnet\hostd.json"
nssm set sapps-hostd    AppDirectory C:\Users\foli4\sApps-realnet\packages\p2p-core

# Same settings for each of the four names (repeat with sapps-seednode, sapps-hub, sapps-hostd)
foreach ($n in 'sapps-tunnel','sapps-seednode','sapps-hub','sapps-hostd') {
  nssm set $n Start SERVICE_AUTO_START
  nssm set $n AppExit Default Restart
  nssm set $n AppRestartDelay 2000
  nssm set $n AppStopMethodConsole 2000
  nssm set $n AppStopMethodWindow 0
  nssm set $n AppStopMethodThreads 0
  nssm set $n AppStdout C:\sapps-realnet\logs\$n.log
  nssm set $n AppStderr C:\sapps-realnet\logs\$n.log
  nssm set $n AppRotateFiles 1
  nssm set $n AppRotateOnline 1
  nssm set $n AppRotateBytes 10485760
}

# Print the agent's DID (the --host-did)
cd C:\Users\foli4\sApps-realnet\packages\p2p-core
node --import tsx scripts/hostd.ts did --config C:\sapps-realnet\hostd.json
```

## 5. Start them (admin PowerShell)

```powershell
Start-Service sapps-tunnel, sapps-seednode, sapps-hub, sapps-hostd
Get-Service sapps-*
```

All four should say `Running`. Logs are in `C:\sapps-realnet\logs\` (`sapps-hub.log` should show `hub_ready`, `sapps-hostd.log` should show `hostd_ready`).

## 6. Run the 3 restarts (normal PowerShell)

Take the Seednode address from `seednodeEndpoints` in `realnet-hub.json`, and the Hub DID from `sapps-hub.log` (`hub_ready`).

```powershell
cd C:\Users\foli4\sApps-realnet\packages\p2p-core
pnpm.cmd exec tsx scripts/realnet.ts control --seed "/dns4/seed.daup.co.za/tcp/443/tls/ws/p2p/<SEEDNODE_ID>" --hub-did <HUB_DID> --host-did <HOSTD_DID> --service hub --runs 3
pnpm.cmd exec tsx scripts/realnet.ts control --seed "/dns4/seed.daup.co.za/tcp/443/tls/ws/p2p/<SEEDNODE_ID>" --hub-did <HUB_DID> --host-did <HOSTD_DID> --service seednode --runs 3
```

How a run is timed: the clock starts when the command is sent. The bot then signs in to the Hub through the Seednode every 250 ms. It must first see that fail (the service went down), then succeed (it is back). A sign-in through the Seednode succeeds only when the Seednode accepts the connection and the Hub has its relay slot again, so one check covers both services.

**Pass** looks like this for each of the 3 runs, then a last line:

```
{"stage":"run","run":1,"pass":true,"ms":9120,"sawDown":true,"maxMs":30000}
...
{"stage":"final","pass":true,"runs":3,"msEach":[9120,8800,9400]}
```

The exit code is 0 only when every run is under 30 000 ms. A failing run stops the series and prints a `reason` (`not_healthy_in_time`, `never_went_down`, `refused`, `unreachable`, `not_healthy_before_command`).

Audit: `C:\sapps-realnet\logs\hostd-audit.jsonl` has one JSON line per request (who, command, service, ok or refused).

## Other commands

```powershell
# stop or start one service by the bot, same way:
pnpm.cmd exec tsx scripts/realnet.ts control --action stop ...   # then --action start
# remove everything (keeps configs, keys, logs, passphrase file):
cd C:\Users\foli4\sApps-realnet\packages\seednode\deploy\windows
.\uninstall-services.ps1            # add -RemoveSecrets to delete the stored passphrase too
```

## Notes and limits

- The services run as `LocalSystem` (NSSM default), which is what lets `sapps-hostd` stop and start the other two. **`sapps-hostd` runs as SYSTEM.** It can control only the names in the `services` map of `hostd.json` (here `sapps-hub` and `sapps-seednode`); a request can never add a name.
- Because hostd obeys `hostd.json`, whoever can edit that file can make a SYSTEM service stop or start any service. The install script locks the file on every run: SYSTEM and Administrators full control, Users read-only. Check with `icacls C:\sapps-realnet\hostd.json`. Also keep `C:\sapps-realnet` itself writable by Administrators only; a folder that lets Users rename files lets them swap the file.
- No service depends on another in Windows. A dependency would make `sc stop sapps-seednode` fail while the Hub runs.
- After a Seednode restart the Hub takes its slot back within `relayCheckMs` (default 5 s in `realnet-hub.json` and `hostd.json`). If a Seednode run is near 30 s, lower it (min 1000).
- `sapps-hostd` also answers a signed status (`role: hostd`) to DIDs in `statusAllow`.
- Linux hosts: set `"platform": "systemd"` and map names to unit names. The same agent uses `systemctl` (not run on a real Linux host yet).
- The reply `ControlDone` means "accepted". The real result is in `sapps-hostd.log` (`service_result`) and in the controller's health timing.
