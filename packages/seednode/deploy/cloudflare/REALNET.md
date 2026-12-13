# Real-network run (milestone k69c8fe1e)

Goal: a client on another network (phone hotspot) reaches the Hub through the Seednode, with a real TURN server. Three runs must connect.

```
client (hotspot) --wss 443--> Cloudflare --tunnel--> Seednode (127.0.0.1:4101) <--wss-- Hub (same PC, no open port)
client <========== WebRTC (direct, or relayed by Cloudflare TURN) ==========> Hub
```

You need: Windows PC, the sApps repo with this branch, Node and `pnpm.cmd`, the domain `daup.co.za` on Cloudflare, a phone with a hotspot, a laptop (or the phone) for the client, Chrome.

All commands are PowerShell. Run `pnpm.cmd install` once in the repo root first. Pick one working folder for your private files, for example `C:\sapps-realnet`. Nothing in it goes into git.

## 1. Cloudflare Tunnel (once)

```powershell
winget install --id Cloudflare.cloudflared
cloudflared tunnel login                      # opens the browser; pick daup.co.za
cloudflared tunnel create sapps-seed          # prints the tunnel ID and writes %USERPROFILE%\.cloudflared\<ID>.json
cloudflared tunnel route dns sapps-seed seed.daup.co.za
cloudflared tunnel route dns sapps-seed realnet.daup.co.za
```

Copy `packages/seednode/deploy/cloudflare/cloudflared.config.example.yml` to `%USERPROFILE%\.cloudflared\config.yml`. Replace `<TUNNEL_ID>` and `<you>`. The `.json` file in `.cloudflared` is the tunnel's secret: keep it out of git.

Start the tunnel and leave it running (window 1):

```powershell
cloudflared tunnel run sapps-seed
```

## 2. Seednode (window 2)

```powershell
mkdir C:\sapps-realnet
copy packages\seednode\deploy\cloudflare\seednode.config.example.json C:\sapps-realnet\seednode.json
$env:SAPPS_KS_PASS = "<a passphrase you choose>"
pnpm.cmd -F @sapps/seednode start -- --config C:\sapps-realnet\seednode.json
```

It listens on `127.0.0.1:4101` (plain ws) and announces `wss://seed.daup.co.za`. Its output has a line like:

```
"seednode": {"did":"did:key:z6Mk...","addrs":["/dns4/seed.daup.co.za/tcp/443/tls/ws/p2p/12D3KooW..."]}
```

Keep that `addrs` value. It is the **Seednode address**. Check from any browser that `https://seed.daup.co.za` answers (an error page from the Seednode is fine; a Cloudflare 502 or 1033 means the tunnel is not running).

## 3. TURN key (once)

Cloudflare dashboard, **Realtime**, **TURN Server**, create a key. Save the key ID and the secret (shown once). Put them in a file that git ignores, `packages\p2p-core\.env`:

```
CF_TURN_KEY_ID=<key id>
CF_TURN_API_TOKEN=<secret>
```

(or set `$env:CF_TURN_KEY_ID` and `$env:CF_TURN_API_TOKEN` in each window). The scripts never print them. Every `--turn` run asks Cloudflare for fresh short-lived credentials.

## 4. Client DIDs

Each client has a key; its DID must be in the Hub's `clientAllow`.

- Node client: `pnpm.cmd -F @sapps/p2p-core exec tsx scripts/realnet.ts did`. It prints `{"stage":"did","did":"did:key:..."}` and keeps the key in `packages\p2p-core\.realnet\client.key.json` (gitignored; do not share it).
- Chrome: the page (step 7) shows its DID at the top. It is kept in that browser's local storage. Use one Chrome profile for the runs.

## 5. Hub (window 3)

```powershell
copy packages\seednode\deploy\cloudflare\realnet-hub.example.json C:\sapps-realnet\realnet-hub.json
```

Edit it: put the Seednode address in `seednodeEndpoints`, and the client DIDs in `clientAllow`. Then:

```powershell
pnpm.cmd -F @sapps/p2p-core exec tsx scripts/realnet.ts hub --config C:\sapps-realnet\realnet-hub.json --turn
```

Wait for `relay_reservation` with `"ok":true` and `hub_ready`. The `hub_ready` line has the **Hub DID**. Keep this window open and save its output (`... | Tee-Object C:\sapps-realnet\hub.log`). Add a new client DID later by editing `clientAllow` and restarting the Hub.

This test Hub is the P2P layer only (key, relay slot, DID sign-in). The full Hub (`hub-node.config.example.json` in this folder, `pnpm.cmd -F @sapps/hub-node start -- --config ...`) takes the same `network` and `clientAllow` and works the same for the client. Its Hub DID is printed at start. Start only one of the two at a time. The full Hub does not fetch TURN credentials in this kit.

## 6. The three runs

Put the client on the phone hotspot (not your home Wi-Fi). Check the PC's own Wi-Fi is unchanged: the Hub stays at home.

**Run 1. Node client on the hotspot** (laptop on the hotspot):

```powershell
pnpm.cmd -F @sapps/p2p-core exec tsx scripts/realnet.ts client --seed "<Seednode address>" --hub-did "<Hub DID>" --turn | Tee-Object C:\sapps-realnet\run1.log
```

**Run 2. Chrome on the hotspot**: open `https://realnet.daup.co.za/#t=<token>` (step 7), paste the Seednode address and Hub DID, tick **use Cloudflare TURN**, press **Run**.

**Run 3. Chrome, relay-only** (forces the path through Cloudflare TURN): same page, tick **relay-only** too, press **Run**. (A Node version: add `--relay-only` to the Run 1 command.)

Run each three times if you want margin; the milestone needs 3 of 3 to connect.

## 7. Browser page (window 4)

```powershell
pnpm.cmd -F @sapps/p2p-core exec tsx scripts/realnet.ts page
```

It prints `openThrough: https://<your page hostname>/#t=<token>`. Use `https://realnet.daup.co.za/#t=<token>`. The token (random on each start) lets the page fetch TURN credentials; the part after `#` never reaches Cloudflare or the server logs. Do not share the link. You can prefill the form: `https://realnet.daup.co.za/?seed=<Seednode address>&hub=<Hub DID>#t=<token>`.

## What a pass looks like

The client prints one JSON line per stage, then `final`. The browser shows the same lines and PASS or FAIL. Node exit code 0 means pass.

```
{"stage":"start", ...}
{"stage":"seednode_connected","ok":true,"ms":300, ...}     reached wss://seed.daup.co.za
{"stage":"signin_relay","ok":true,"circuit":true, ...}     signed in through the Seednode relay
{"stage":"webrtc","ok":true,"upgraded":true, ...}          direct (or TURN) link replaced the relay
{"stage":"candidate_type","type":"relay/host"}             browser only: ICE pair; "relay" means TURN carried it
{"stage":"signin_webrtc","ok":true, ...}                   signed in again over the WebRTC link
{"stage":"final","pass":true,"totalMs":2100}
```

- A run **passes** when `signin_relay` is ok. With `--relay-only`, or when you pass `--require-webrtc`, `webrtc` and `signin_webrtc` must be ok too. The relay-only run is the proof that TURN works.
- `candidate_type` is filled in by Chrome only. Node cannot read it, so it prints `null`. In the relay-only run, Chrome should show a `relay` type on at least one side.
- A failed stage prints `"ok":false` with the error text and the run stops there. The `final` line is `"pass":false`.

## What to send back

For each run: the full JSON output (Node: the `.log` file; Chrome: copy the text box), plus the Hub window log and the Seednode window output from the same time. Add: the network the client was on (phone carrier), the date and time, and the Chrome version. Do not send `.env`, `.realnet\*.key.json` or `%USERPROFILE%\.cloudflared\*.json`.

## Known risk: Cloudflare may close idle WebSockets

The Hub holds one long WebSocket to the Seednode through Cloudflare for its relay slot. Cloudflare can close a WebSocket that carries no traffic for a while (about 100 seconds). How it shows:

- Hub log: `{"stage":"peer_disconnect", ..., "seednode":true}`, then `heartbeat` lines with `"seednodeConnected":false` or `"relayAddrs":0`, and a client at that time fails at `signin_relay`.
- cloudflared window: lines about a connection or stream being closed, or `context canceled`.

The Hub pings the Seednode every 25 s (`keepaliveMs` in the Hub config) to avoid this. If you still see disconnects, lower `keepaliveMs` to 10000 and tell us. A Seednode restart also drops the slot; restart the Hub after it.

Also: a relayed connection lasts at most 120 s and carries 2 MiB (Seednode `relay` limits), which is enough for these runs.

## Troubleshooting

| What you see | Likely cause |
| --- | --- |
| `seednode_connected` fails | tunnel not running, wrong address, DNS not routed yet |
| `signin_relay` says `refused` | client DID is not in `clientAllow`, or the Hub was not restarted |
| `signin_relay` says `unreachable` | Hub not running, slot lost (see idle risk above) |
| `webrtc` fails, no TURN | the networks block direct UDP: run again with `--turn` |
| `turn_credentials` error | missing or wrong `CF_TURN_KEY_ID` or `CF_TURN_API_TOKEN` |
| `webrtc` fails even with relay-only | TURN blocked on the hotspot; note the carrier and send the log |

## Later: services (milestone kf9a74d27, not built)

For the "restart a Hub and a Seednode run as services" milestone, the Seednode, Hub and `cloudflared` must run as Windows services. `cloudflared service install` covers the tunnel. The Seednode and Hub need a service wrapper (for example NSSM, or `node-windows`) that sets `SAPPS_KS_PASS` from a protected place and restarts on exit. The bot's start/stop/restart commands then call the service names. None of this exists yet.
