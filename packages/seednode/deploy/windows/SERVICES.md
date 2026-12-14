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
git fetch C:\Users\foli4\sApps feat/host-services
git checkout --detach FETCH_HEAD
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

If your execution policy blocks `.ps1` files (it may, on purpose), do not change it. Run the script text as a command instead. A command is not a script file, so the policy does not apply, and nothing is loosened:

```powershell
cd C:\Users\foli4\sApps-realnet\packages\seednode\deploy\windows
& ([scriptblock]::Create((Get-Content .\install-services.ps1 -Raw))) -ControllerDid did:key:z6Mk...the-controller-DID-from-step-2
```

The same works for `uninstall-services.ps1`. The services themselves run no `.ps1` and the script never touches the execution policy: the Seednode service runs `node scripts/seednodeLaunch.ts`, which reads the passphrase file with `powershell.exe -NoProfile -NonInteractive -Command` and gives it to the Seednode process only. It is never printed or logged.

It asks for the Seednode passphrase (hidden). It writes `C:\sapps-realnet\hostd.json` (copying the Seednode address from `realnet-hub.json`), installs the four services, and prints the agent's DID (`{"stage":"did","did":"did:key:..."}`). Write that down: it is the `--host-did`.

Check `-HubFlags`: the script starts the Hub as `realnet.ts hub --config C:\sapps-realnet\realnet-hub.json --turn`. If `start-realnet.bat` uses other flags, pass them: `-HubFlags "--turn --debug-ice"`. The Hub key is `packages\p2p-core\.realnet\hub.key.json`, the same file as when you started it by hand.

Re-running the script is safe. To change the passphrase add `-ResetPassphrase`.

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
