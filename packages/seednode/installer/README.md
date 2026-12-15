# Seednode Windows installer (developer guide)

Builds one `.exe` a business owner can run on a clean Windows 10/11 PC. No Node, pnpm, git or repo is needed there.

## What ends up on the customer's PC

| Where | What |
|---|---|
| `C:\Program Files\sApps Seednode\` | `node.exe` (official Node 26.14.0), `cloudflared.exe` (Cloudflare 2026.12.0, for the automatic address), `app\seednode.mjs` (one esbuild bundle), `app\native\*.node` (SQLite and WebRTC addons), `sapps-seednode.exe` (WinSW 2.15.0) and its `.xml`, plus `sapps-seednode-tunnel.exe` (a second WinSW copy), its `.xml` and `cloudflared-quick.yml` |
| `C:\ProgramData\sApps\Seednode\config\seednode.json` | the settings the three questions made |
| `...\secrets\seednode.pass.dpapi` | the passphrase, Windows DPAPI (machine scope). Folder: SYSTEM and Administrators only |
| `...\keys`, `...\data`, `...\logs` | key store (Administrators/SYSTEM only), database (and the tunnel's own `cloudflared-quick.yml` and pid file), service logs |
| `...\status\connection-code.txt` | the connection code (one line, no secret). The last installer page offers to open it. The code (v2, `SEED-XXXX-...`) holds the Seednode key, not the address: a new public address does not change it |
| `...\status\health.json` | the health report, rewritten on every change (also served at `http://127.0.0.1:4199/health`, this PC only) |

Service `sapps-seednode`: automatic start (not delayed), after the Windows network (Dnscache, NlaSvc) services; restarts after a crash (2 s for the first three failures, then 30 s). The tunnel service `sapps-seednode-tunnel` (cloudflared) starts the same way and retries the first 12 failures after 3 s (network not ready after a boot), then every 30 s; runs as LocalSystem. The service XML holds no secret. The Seednode reads the DPAPI file itself.

## The three questions

1. Seednode name (letters, digits, `. - _`).
2. Passphrase, typed twice (10+ characters).
3. Address: **Automatic (recommended)** or **I have my own address** (a multiaddr such as `/dns4/seed.example.com/tcp/443/tls/ws`).

Everything else is a default. Abuse limits are on: the config sets no `limits`, `relay` or `seats` fields, so the Seednode's built-in caps apply. An upgrade (config and passphrase file already there) skips the questions and keeps the key and settings.

**Automatic** = a Cloudflare *quick tunnel*. No Cloudflare account, no domain, no router port. The Seednode listens on `127.0.0.1:4100/ws` only and `cloudflared.exe` runs as its own Windows service, `sapps-seednode-tunnel` (metrics on `127.0.0.1:4198`, forwarding to port 4100). The Seednode reads the current name from cloudflared's `/quicktunnel` metrics and does not start cloudflared itself. Config `"tunnel": {"mode": "service", "metricsPort": 4198, ...}`; `{"mode": "quick"}` (cloudflared as a child of the Seednode) is kept for dev and tests. cloudflared gets a random `https://<words>.trycloudflare.com` name. The Seednode checks that name answers with its own reply, then announces `/dns4/<name>/tcp/443/tls/ws/p2p/<id>` and writes it to the service log (`public address: [...]`). If the Seednode crashes, the tunnel keeps its name, so the restarted Seednode is "ok" after one public check (a few seconds). If cloudflared stops, WinSW restarts it (a new name then).

- Quick tunnels are for getting started. **The address changes every time cloudflared (the tunnel service) restarts; a Seednode restart keeps it.** The connection code (v2) holds only the Seednode key, so it stays the same. The Seednode signs its current address and gives it to the directory Seednodes in `directoryPeers` (and `network.seednodeEndpoints`); a Hub that joined with the code looks the address up at every start. The default directory is the owner's Seednode at seed.daup.co.za (`directoryPeers` left out of the config); `"directoryPeers": []` turns it off. v1 codes still work.
- Cloudflare gives quick tunnels no uptime promise and limits how many can be made (HTTP 429 after many in a short time). The owner's own named tunnel or a sApps-run stable name is the upgrade.
- cloudflared gets its own settings file (`cloudflared-quick.yml` in the program folder, no routes). Without it, cloudflared reads `%USERPROFILE%\.cloudflared\config.yml`, and a named tunnel's routes there make every request answer 404.

**I have my own address** (advanced) listens on `127.0.0.1:4100/ws` and announces the address typed. No tunnel of ours runs. Use it with your own named tunnel or reverse proxy on the same PC and point it at `http://127.0.0.1:4100`. No router port and no firewall rule. The address must be `/dns4/<public name>/tcp/<port>/tls/ws` (the Seednode and the address records accept nothing else). Setup refuses a plain `/ws`, a plain TCP address, an IP, `localhost`, `.local` names, a `/p2p/` part or a bad port, with a plain message. An upgrade from 0.1.6 or older rewrites the old `0.0.0.0:4100` listener of an own-address config to the ws one. The page says "working" while it listens; it does not check from outside that the address answers (follow-up).

## Health report

Both choices write the same JSON, for the "Is it working?" check (next milestone):

```json
{ "overall": "ok | down | starting", "seednodeDid": "did:key:...", "version": "0.1.0", "address": "/dns4/.../p2p/12D3...",
  "tunnel": { "state": "up | down | starting", "host": "x.trycloudflare.com", "address": "...", "changedAt": "...", "lastError": "...", "starts": 1,
              "reason": "rate_limited | no_internet | cannot_start | exited | not_answering | null", "nextAttemptAt": "... | null" },
  "updatedAt": "..." }
```

`tunnel` is `null` for "own address". While down, `reason` says why in one word and `nextAttemptAt` says when cloudflared starts again (it never stops retrying). `overall` turns `down` at once when cloudflared exits, and within about 11 s when the public name stops giving the Seednode's reply (checked every 4 s, two misses in a row). No key, passphrase or file path is in it. The endpoint answers only `GET /health` with a `127.0.0.1` or `localhost` Host header.

## "Is my Seednode working?" (the check)

How the customer opens it: Start menu > sApps Seednode > **Is my Seednode working** (no "?": Windows forbids it in a shortcut name) (also a tick box on the last setup page). It runs `open-status.cmd` (a batch file, no PowerShell): the live page `http://127.0.0.1:4199/` when the Seednode answers there, else the saved page `C:\ProgramData\sApps\Seednode\status\status.html` (rewritten every 5 s; turns red by itself when it is older than 30 s). The page refreshes every 5 s, shows the Seednode name, "Safety limits: on" and the connection code with a Copy button. No external font, script or picture.

| Page | Cause (found by code) | Fix shown |
|---|---|---|
| Green: Your Seednode is working | public address up (or own address) | none |
| Amber: Your Seednode is starting | public address being made | wait a minute |
| Amber: Your Seednode is waiting | Cloudflare answered 429 | "will try again by itself at HH:MM" |
| Red: no internet | public address down and the PC reaches neither 1.1.1.1 nor 8.8.8.8, or cloudflared says no host | check Wi-Fi / cable, open a web page |
| Red: no public address | tunnel service stopped or not answering (down within about 4 s of a kill) | restart this computer; then run setup again |
| Red: number taken | Seednode port (4100) used by another program; it retries every 30 s | restart; close other programs |
| Red: number 4199 taken | status page port used by another program (Seednode itself keeps running; the saved page shows this) | restart; close other programs |
| Red: passphrase | the saved passphrase does not open the key (or its file is missing) | run setup again, type the passphrase again (setup asks only that) |
| Red: settings not allowed | a limit or setting is out of range (limits can never be 0 or off) | remove (keep the key) and install again |

The service stays up in this problem mode (`src/guard.ts`) and writes `health.json` and `status.html`, so the page shows red instead of the service crash-looping. `/health` JSON is unchanged for tools (new fields: `name`, `problem`, `internet`, `healthPortBusy`).

## Build

From the repo root, in a normal PowerShell (no execution-policy change; it is a Node script, not a `.ps1`):

```powershell
cd <repo root>
pnpm.cmd install
pnpm.cmd -F @sapps/seednode run build:installer
```

Output: `packages\seednode\installer\out\sApps-Seednode-Setup-<version>.exe`.

- Needs Inno Setup 6 for the last step: `winget install JRSoftware.InnoSetup` (or set `ISCC` to the path of `ISCC.exe`).
- `pnpm.cmd -F @sapps/seednode run build:installer -- --stage-only` stages and bundles without Inno Setup.
- `node.exe`, WinSW and `cloudflared.exe` are downloaded once into `installer\.cache` and checked against pinned SHA-256 values in `build.mjs` (Node: nodejs.org `SHASUMS256.txt`; WinSW: the GitHub release asset digest, since WinSW publishes no checksum file; cloudflared: the checksum list in the release notes of [cloudflared 2026.12.0](https://github.com/cloudflare/cloudflared/releases/tag/2026.12.0), which matches the asset digest). A mismatch deletes the file and stops the build.
- `.cache`, `staging` and `out` are git-ignored. No binary is committed.
- To change a pinned version, change `PINS` in `build.mjs` and take the new hash from the publisher.

## Checks without installing anything

```powershell
pnpm.cmd -F @sapps/seednode run check:installer    # static: 3 pages, restart on failure, no secret in XML, uninstall removes the service
pnpm.cmd -F @sapps/seednode run check:uninstall    # static: what Remove deletes, and the by-hand list
pnpm.cmd -F @sapps/seednode run smoke:installer    # runs staging\node.exe + the bundle with a temp config, key store and DPAPI file
```

The smoke test stores a canary passphrase, starts the Seednode, checks it listens on 127.0.0.1 only, prints its DID and shows limits on, restarts it (same DID), tries a wrong passphrase (must refuse), then scans every temp file and all captured output for both passphrases (UTF-8, UTF-16, base64). It never installs a service.

## Unsigned build

The `.exe` is not code-signed. Windows SmartScreen shows "Windows protected your PC". The customer clicks **More info**, then **Run anyway**. Put this in the customer guide. Signing costs money and is the owner's decision.

## Remove

Settings, Apps, "sApps Seednode", Uninstall. It stops and deletes the service and the program folder. It then asks, in plain words, whether to keep the Seednode's key and settings. The default is **Yes (keep)**, so a later install gives the same connection code. **No** deletes C:\ProgramData\sApps\Seednode and C:\ProgramData\sApps. The saved pages and logs are always deleted. The installer makes no registry keys, scheduled tasks or firewall rules. pnpm.cmd -F @sapps/seednode run check:uninstall checks this in the .iss and prints the by-hand list. A silent uninstall keeps the data unless you pass `/PURGE=1`:

```powershell
"C:\Program Files\sApps Seednode\unins000.exe" /VERYSILENT /PURGE=1
```

## What the clean-PC test (next step) will do

On a clean Windows VM with no Node or git:

1. Run the installer by double-click. Answer the three questions.
2. Check the service is running, `config` and `logs` exist, and the secrets folder is not readable by a normal user.
3. Reboot 3 times and kill `node.exe` 3 times (Task Manager and `taskkill /F`). After each, the service must be back and report the same DID in `logs`.
4. Search every file under `C:\ProgramData\sApps` and the installer log (`/LOG`) for the passphrase: must be found 0 times.
5. Uninstall with data deletion. Nothing of the Seednode should be left.

## Real quick-tunnel check (no install)

Starts a Seednode from source with a real quick tunnel, dials it over wss through the public name from this PC (libp2p dial, same peer id), kills cloudflared and times the health report going `down`. One JSON line per run. Free, no account. Runs 30 s apart to stay under Cloudflare's rate limit.

```powershell
cd <repo root>\packages\seednode
node installer/build.mjs --stage-only    # or only fetch: the script uses installer\.cache\cloudflared-2026.12.0-windows-amd64.exe
node --import tsx scripts/quickTunnelRun.ts --runs 10                 # add --reannounce yes to also wait for the new name after the kill
```

## Known limits (`shortcut:` notes)

- shortcut: the service runs as LocalSystem. A virtual service account would be tighter, but the machine-scope DPAPI file and the ACLs are set up for SYSTEM. Revisit with the tunnel step.
- shortcut: the key is created on first start (`createKeyIfMissing: true`). A lost key file therefore makes a new identity instead of stopping the Seednode. Switch it off after the first start when the "Is it working?" check exists.
- shortcut: only Windows x64. The bundle loads the win32-x64 addons only.
- Third-party licences (Node, WinSW, libp2p, etc.) are not yet listed in the installer.
