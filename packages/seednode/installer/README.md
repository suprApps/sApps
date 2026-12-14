# Seednode Windows installer (developer guide)

Builds one `.exe` a business owner can run on a clean Windows 10/11 PC. No Node, pnpm, git or repo is needed there.

## What ends up on the customer's PC

| Where | What |
|---|---|
| `C:\Program Files\sApps Seednode\` | `node.exe` (official Node 26.14.0), `app\seednode.mjs` (one esbuild bundle), `app\native\*.node` (SQLite and WebRTC addons), `sapps-seednode.exe` (WinSW 2.15.0) and its `.xml` |
| `C:\ProgramData\sApps\Seednode\config\seednode.json` | the settings the three questions made |
| `...\secrets\seednode.pass.dpapi` | the passphrase, Windows DPAPI (machine scope). Folder: SYSTEM and Administrators only |
| `...\keys`, `...\data`, `...\logs` | key store (Administrators/SYSTEM only), database, service logs |

Service `sapps-seednode`: automatic (delayed) start, restarts after a crash (5 s, 10 s, 30 s, then 30 s again), runs as LocalSystem. The service XML holds no secret. The Seednode reads the DPAPI file itself.

## The three questions

1. Seednode name (letters, digits, `. - _`).
2. Passphrase, typed twice (10+ characters).
3. Address: **Automatic (recommended)** or **I have my own address** (a multiaddr such as `/dns4/seed.example.com/tcp/443/tls/ws`).

Everything else is a default. Abuse limits are on: the config sets no `limits`, `relay` or `seats` fields, so the Seednode's built-in caps apply. An upgrade (config and passphrase file already there) skips the questions and keeps the key and settings.

"Automatic" is a placeholder in this build: the Seednode listens on `127.0.0.1:4100` only, so nothing is exposed. The next milestone adds the tunnel and fills in the public address. "Own address" listens on `0.0.0.0:4100` and announces the address typed.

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
- `node.exe` and WinSW are downloaded once into `installer\.cache` and checked against pinned SHA-256 values in `build.mjs` (Node: nodejs.org `SHASUMS256.txt`; WinSW: the GitHub release asset digest, since WinSW publishes no checksum file). A mismatch deletes the file and stops the build.
- `.cache`, `staging` and `out` are git-ignored. No binary is committed.
- To change a pinned version, change `PINS` in `build.mjs` and take the new hash from the publisher.

## Checks without installing anything

```powershell
pnpm.cmd -F @sapps/seednode run check:installer    # static: 3 pages, restart on failure, no secret in XML, uninstall removes the service
pnpm.cmd -F @sapps/seednode run smoke:installer    # runs staging\node.exe + the bundle with a temp config, key store and DPAPI file
```

The smoke test stores a canary passphrase, starts the Seednode, checks it listens on 127.0.0.1 only, prints its DID and shows limits on, restarts it (same DID), tries a wrong passphrase (must refuse), then scans every temp file and all captured output for both passphrases (UTF-8, UTF-16, base64). It never installs a service.

## Unsigned build

The `.exe` is not code-signed. Windows SmartScreen shows "Windows protected your PC". The customer clicks **More info**, then **Run anyway**. Put this in the customer guide. Signing costs money and is the owner's decision.

## Remove

Settings, Apps, "sApps Seednode", Uninstall. It stops and deletes the service and the program folder. It then asks whether to delete the Seednode's key, settings and logs. The default answer is **No**, because deleting the key cannot be undone. A silent uninstall keeps the data unless you pass `/PURGE=1`:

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

## Known limits (`shortcut:` notes)

- shortcut: the service runs as LocalSystem. A virtual service account would be tighter, but the machine-scope DPAPI file and the ACLs are set up for SYSTEM. Revisit with the tunnel step.
- shortcut: the key is created on first start (`createKeyIfMissing: true`). A lost key file therefore makes a new identity instead of stopping the Seednode. Switch it off after the first start when the "Is it working?" check exists.
- shortcut: only Windows x64. The bundle loads the win32-x64 addons only.
- Third-party licences (Node, WinSW, libp2p, etc.) are not yet listed in the installer.
