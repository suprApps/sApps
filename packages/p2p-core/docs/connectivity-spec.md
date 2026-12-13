# sApps P2P connectivity spec

Status: draft. Docs only. Written against master `f25a25d9` (libp2p `^3.5.3`, `@libp2p/webrtc ^7.0.5`, `@libp2p/websockets ^10.1.27`, `@libp2p/circuit-relay-v2 ^4.2.19`, `@libp2p/kad-dht ^16.4.11`, `@libp2p/noise ^17.0.9`, `@libp2p/yamux ^8.0.9`).

Goal: a libp2p layer that works across cloud/edge bootstrap nodes, desktop and mobile clients, and browsers, behind hostile NATs and firewalls.

Rules: this spec adds no rule that contradicts `packages/p2p-core/PRINCIPLES.md`. Numbers come from `src/network/limits.ts`, `src/network/relay.ts`, `src/network/status.ts`, `src/network/monitor.ts` and `packages/seednode/src/registry.ts`. Nothing here was run or built.

Each section gives **Today** (with files), **Target**, **Gap**. Decisions that are still open are in `docs/adr/` (status "proposed").

The device x network x transport matrix, every cell marked and proven, is in [connectivity-matrix.md](connectivity-matrix.md).

## How to read the marks

- **Verified**: read in a current libp2p source on 2026-12-10. The link is given.
- **UNVERIFIED**: from memory or not found in the sources I could read. Do not build on it before checking. All of them are listed in section 9.
- **S** (in status columns): supported in our code and passing an automated test, but only on loopback (one machine). Not yet proven on a real network.
- Facts about libp2p are collected in the table "libp2p facts" at the end of this file.

---

## 1. Roles and environments

### Today
- **Hub** (a node run by a business). Built by `src/network/node.ts` (`createNode`, `startNode`). Transports: TCP, WebSockets, WebRTC, circuit-relay transport. Noise, Yamux, Identify, Ping, Kademlia DHT with its own protocol `/sapps/kad/1.0.0`. Peer id comes from the DID key (`libp2pKeyFromSigner`).
- **Seednode** (always-on cloud node). `packages/seednode/src/seednode.ts`, `run.ts`. Runs a circuit relay v2 server (`relay.ts`), the seat-ack handler, and the signed status handler. One Seednode per config; `network.seednodeEndpoints` in `P2PCoreConfig` is a list but only one is modeled and tested.
- **Controller / monitor bot.** `src/network/monitor.ts`, `status.ts`. Pull-based, read-only health. See goal-3 notes.
- **Desktop client.** Same code as a Hub (Node). No separate role in code.
- **Browser client.** `src/browser.ts` only: DID, signing, event bus, B2B validation, in-memory replay guard, config parsing. `tests/browserBundle.test.ts` keeps Node code out. There is no libp2p node in the browser build.
- **Mobile client.** Nothing.

### Target
Five roles with fixed duties:

| Role | Listens | Relays | Stores | Dials |
|---|---|---|---|---|
| Seednode | yes (public, TCP + `/tls/ws` + more) | yes (circuit relay v2 server) | SQLite (seats) | Hubs, other Seednodes |
| Hub | maybe (often behind NAT) | no | SQLite + Helia blocks | Seednode, peers |
| Desktop client | no | no | local files | Seednode, Hub |
| Browser client | no (cannot open ports) | no | IndexedDB / OPFS | Seednode (`/tls/ws`), Hub via relay |
| Mobile client | no | no | depends on ADR-005 | like browser or like desktop |

A Hub is "reachable" or "private". A private Hub keeps a relay reservation on a Seednode and is reached through it.

### Gap
- No browser libp2p node factory (`node.ts` imports `@libp2p/tcp`).
- No role flag in code. A Seednode and a Hub differ only by options: `seednode.ts` always sets `relayServer`; `startHub` sets `reserveOnSeednodes` (through `createP2PCore`) whenever `network.seednodeEndpoints` is not empty. Fixed 2026-12-11: before that only `tests/relay.test.ts` reserved a slot, so a real Hub never held one. `start()` waits up to `natTimeouts.seednodeMs` for the first slot and emits `BusError` (`relay-reservation`) if none comes; libp2p reserves on every endpoint it can reach. Proven by `packages/hub-node/tests/hubRelay.test.ts`: a Hub with no direct address, a client by DID, `via` = `seednode`, a B2B ack, 10 of 10 runs.
- Mobile has no owner decision (ADR-005).

Review: approved (independent re-review, 2026-12-12, see spec-review.md)

---

## 2. Transport per environment

### Today
- `node.ts` lists: `tcp()`, `circuitRelayTransport()`, `webSockets()`, `webRTC({ rtcConfiguration: { iceServers } })`. Noise for encryption, Yamux for muxing.
- Tests use `127.0.0.1` only. Real TURN, real STUN, and real TLS are untested (`STATUS.md`).
- `webTransport` and `webRTCDirect` are not imported.

### What libp2p offers (see the facts table)
- TCP: not in browsers. [CONFIGURATION.md](https://github.com/libp2p/js-libp2p/blob/main/doc/CONFIGURATION.md)
- WebSockets: browsers can dial `/tls/ws` addresses. [websockets README](https://github.com/libp2p/js-libp2p/blob/main/packages/transport-websockets/README.md)
- WebTransport: dial only, no listening in Node. [webtransport README](https://github.com/libp2p/js-libp2p/blob/main/packages/transport-webtransport/README.md)
- WebRTC (via relay) and WebRTC Direct (no relay, needs a public UDP port and a cert hash). Browsers can dial WebRTC Direct but cannot listen. [webrtc README](https://github.com/libp2p/js-libp2p/blob/main/packages/transport-webrtc/README.md)

### Target

| Client environment | Primary path to Seednode | Path to a private Hub | Fallback |
|---|---|---|---|
| Seednode / Hub (Node) | TCP, `/tls/ws` | TCP direct, then relay | WebRTC |
| Desktop (Node) | TCP or `/tls/ws` | direct (STUN), TURN, relay (the chain in `nat.ts`) | relay over `/tls/ws` on 443 |
| Browser | `/tls/ws` on 443 | relayed connection through the Seednode | WebRTC upgrade over relay (ADR-002, proposed) |
| Mobile | like browser (WebView) or like desktop (ADR-005) | same | same |

Every listener a browser must reach is TLS with a real certificate. Plain `/ws` is for tests and LAN only. Reason: a page served over HTTPS cannot open plain `ws://`. (Browser mixed-content rule: **UNVERIFIED** in libp2p sources, but standard web behavior.)

ADR-001 decides `/tls/ws` first, WebTransport and WebRTC Direct later.

### Gap
- The Seednode has no `/tls/ws` listener, no certificate story, and no domain name in config.
- No browser node factory with `webSockets` + `circuitRelayTransport` + `webRTC` and no TCP.
- WebTransport and WebRTC Direct are not wired and not evaluated on our versions.

Review: approved (independent review, 2026-12-11, see spec-review.md)

---

## 3. NAT and firewall cases

### Today
`src/network/nat.ts` runs a fixed chain per dial, each step with its own time limit from `config.natTimeouts`:

1. `stun`: dial the endpoints the peer announced (direct, STUN through WebRTC ICE).
2. `turn`: dial the peer's `/webrtc` endpoints again with the longer TURN window. Skipped if no `turn:`/`turns:` server is in `config.iceServers`. libp2p fixes ICE servers at node creation, so this step cannot force relay-only.
3. `seednode`: dial `<seednode>/p2p-circuit/p2p/<peer>`.

After each dial it checks `connection.remotePeer` equals the peer asked for (`WrongPeer`, PRINCIPLES rule 1 and 8). A relayed connection is "limited", so the stream is opened with `runOnLimitedConnection: true`. If all steps fail, `NATTraversalFailed` goes on the bus and `connect` returns `null`. It never throws and never stops local work.

Not in code: DCUtR (hole punching), AutoNAT, UPnP/NAT-PMP, a dial gate for private addresses (review M1).

### Target
For each case: what we do and what the user gets.

| Case | What breaks | Path that works | Status |
|---|---|---|---|
| No NAT, public IP | nothing | direct TCP; `/tls/ws` once a TLS listener exists | TCP: S (loopback test only). `/tls/ws`: planned, no TLS listener in code today |
| Cone NAT (full or restricted) | inbound dials | WebRTC with STUN; TCP hole punch is unreliable; relay | relay: tested on loopback. STUN: untested |
| **Symmetric NAT** | port mapping differs per destination, so STUN and hole punching fail | TURN, or the Seednode relay | relay S (loopback). TURN: untested |
| **UDP blocked** | WebRTC, WebTransport, QUIC, TURN over UDP | TCP only: `/tls/ws` to the Seednode, then relay | not in chain order today: steps 1 and 2 wait for their time limit before step 3 |
| **Only 443 open** | any port other than 443 | `/tls/ws` on 443 to the Seednode; TURN over TLS on 443 (ADR-006): **unverified in Node, browser only** | `/tls/ws` relay on 443 is the planned path (not proven; needs a TLS listener and a real-network test); TURN not configured today |
| Corporate proxy that inspects TLS | WebSocket upgrade may fail | none known: report to the user | **UNVERIFIED** how often |

Chain rules to add:
- If UDP is known blocked (all WebRTC dials time out once), skip steps 1 and 2 for a cool-down and go to the relay. The cool-down number is **not set** here. It needs a measurement (open risk R-6).
- The relayed path must carry a full B2B envelope. The relay data limit default is 2 MiB per direction and 120 s per circuit (`relay.ts`). The minimum allowed is `MAX_ENVELOPE_BYTES` + 128 KiB. A long-lived stream does not fit in 120 s: the app must open a new circuit per message batch.
- Hole punching (DCUtR) is ADR-002.

### Gap
- No test of any case on a real network. Goal 2 key result (real TURN, 3 of 3) and goal 4 matrix (0 unknown cells) cover this.
- The chain has no "UDP blocked" shortcut.
- No dial gate: a peer record can send us to loopback or RFC1918 addresses (review M1, PRINCIPLES rule 8).
- A Hub may advertise LAN addresses, and may not learn whether it is reachable: `node.ts` has no AutoNAT. Plausible from the code, not tested.
- Relay reservation: now wired in `startHub` (see section 1). Fixed with it: a relay address from the peer store (`.../p2p-circuit`) is completed with the target peer before dialing (`withPeer` in `nat.ts`); before, the dial reached the Seednode, failed the peer check and closed the shared Seednode connection.
- Node `turns:` is untested: add a Node `turns:` test to the real-network plan (R-12).
- The `/tls/ws` relay on 443 is untested: add it to the real-network plan once the TLS listener exists (R-2).

Review: approved (independent re-review 3, 2026-12-12, see spec-review.md)

---

## 4. Discovery and bootstrap

### Today
- Bootstrap: `bootstrapPeers` from config, through `@libp2p/bootstrap`. `startNode` dials them all, waits up to `bootstrapTimeoutMs`. Reached: `online`. Else dials cached peers (`peerCache.ts`, `peerCacheTTLHours`). Else `island` mode.
- DHT: a Hub publishes a signed `HubPeerRecord` under a key from its DID (`discovery.ts`, namespace `sapps-hub`). Records are checked on publish, on store and on read. Max 16 endpoints of 512 chars each; a record dated more than 5 minutes ahead is refused (`MAX_CLOCK_SKEW_MS`).
- The DHT uses its own protocol `/sapps/kad/1.0.0`, so a Hub never joins the public IPFS DHT (`node.ts`).
- Presence: `presence.ts` caches a record for each connected peer.
- Seednode lookup: none. The Seednode does not answer "where is Hub X".

### Target
- Servers (Seednode, Hubs that are publicly reachable) run the DHT in `server` mode. Browsers do **not** run the DHT: they ask a Seednode (ADR-001 consequences, ADR-003). `@libp2p/kad-dht` runs in browsers (browser build, tested in browsers in CI; F15). We keep browsers off the DHT by design: a walk needs many connections. That is a design reason, not a support gap.
- A client needs, in config: one or more Seednode multiaddrs with `/p2p/<id>` and, for browsers, a `/tls/ws` form with a DNS name.
- Multiple Seednodes (ADR-003, proposed): the client lists N and keeps a reservation on each reachable one. Order and failover are in section 5.
- Records bound to the DID, not to `hubId` (review H3). The cache is keyed by DID and capped (PRINCIPLES rule 6).

### Gap
- No Seednode lookup protocol. Today a browser has no way to find a Hub except a Hub's full multiaddr in config.
- Single Seednode in all tests.
- Review H3 (cache poisoning by `hubId`): mostly fixed. `peerCache.ts` replaces rows by DID (`DELETE ... WHERE did = ?`, `INSERT OR IGNORE`), caps rows at `MAX_PEER_CACHE_ROWS` = 1000 and endpoints at 16 per DID. Left: the primary key is still `(hubId, multiaddr)`; eviction is by age only (see the `shortcut:` comment in `peerCache.ts`).
- M4 (DHT value size): status not checkable. The review file with the H/M ids is not in the repo; the only review document here is [spec-review.md](spec-review.md), which has no H/M list.

Review: approved (independent re-review, 2026-12-12, see spec-review.md)

---

## 5. Failure and recovery

### Today
- **Island mode.** The node runs with no peers. Local work is never blocked (`startNode`).
- **Reconnect watcher** (`node.ts`, `watchReconnect`): while offline, dials bootstrap and cached peers every `reconnectIntervalMs`. Emits `PeerReconnected` / `PeerDisconnected`.
- **Outbound queue** (`messaging/outboundQueue.ts`, SQLite): attempts and delays come from `config.outboundRetry` (configs use 48 attempts, 5 s doubling to 1 h), then `dead`. With no config: 5 attempts, delays 2, 4, 8, 16 s (PR #80, review M5).
- **Replay guard**: SQLite, 7 days.
- **Timeouts**: B2B read 10 s and ack 10 s (`b2bTransport.ts`); status poll 5 s (`status.ts`, `monitor.ts`); NAT steps from config.
- **Health**: `monitor.ts` polls up to `MONITOR_MAX_TARGETS` = 1000 targets, signed report max `STATUS_MAX_REPORT_BYTES` = 2 KiB, clock skew max `STATUS_MAX_SKEW_MS` = 60 s. Nodes never call the bot. The mesh works with the bot stopped (principle of goal 3).
- **Relay reservations**: TTL default 1 h (`reservationTtlMs` 3 600 000 in `relay.ts`). The Hub must renew; a lost Seednode connection ends the reservation (circuit v2 spec: [circuit-v2.md](https://github.com/libp2p/specs/blob/master/relay/circuit-v2.md)).

### Target
Failure table. Each row needs a model test (goal 4 milestone 3) and, where marked, a real test.

| Failure | Expected behavior |
|---|---|
| Seednode down | Hub keeps local work. Queue holds messages. Other Seednodes (ADR-003) are tried. Reconnect watcher retries. |
| Hub offline | Sender queues. `NATTraversalFailed` is emitted, not thrown. |
| Relay reservation expires | Hub renews before expiry; on failure it re-reserves on the next Seednode. |
| UDP blocked | Chain moves to relay (section 3). |
| Message in flight when the relayed circuit hits its data or time limit | Stream resets, sender sees failure, message stays queued (PRINCIPLES rule 3). |
| Outage longer than 30 s | Queue must not mark messages `dead` before the outage ends. `outboundRetry` is wired (PR #80); 48 attempts at 5 s doubling to 1 h is about 38 h. Target retry window is **not set**: owner decision. |
| Clock wrong | Messages outside the allowed skew are refused; the sender is told. |
| Controller stopped | No effect on messages. |

### Gap
- Seednode failover is partial. The Hub reserves a slot on every configured Seednode (`reserveOnSeednodes`, `node.ts`). The client relay stage dials through all of them at once and the first to connect wins (`dialFirst`, `nat.ts`), so a dead Seednode is skipped. Limit: a wrong-peer answer that arrives first fails the stage instead of waiting for the next Seednode.
- The model that checks these rules over seeded runs does not exist yet (goal 4 milestone 3).
- Real restart of Hub and Seednode as services is goal 3, not here.
- Model: `tests/model/connectivity.model.test.ts` checks I1-I6 on `connect()` and the outbound queue over seeded runs. Result: `model: 1000 runs, 0 violations, 22 cells hit` (seeds 20260101, 7, 424242).

Review: approved (independent review, 2026-12-11, see spec-review.md)

---

## 6. Limits and abuse

### Today (numbers copied from code)

Node limits, `src/network/limits.ts`:

| Limit | Default |
|---|---|
| `maxConnections` | 300 |
| `maxIncomingPendingConnections` | 10 |
| `maxConnectionsPerPeer` | 8 |
| `inboundConnectionThreshold` (per second, per host) | 5 |
| streams per connection, in / out: b2b 8 / 8, block 8 / 8, seatAck 4 / 4, status 2 / 2 | as listed |
| rate per peer (burst, per second): b2b 60 / 10, block 100 / 50, seatAck 5 / 0.5, status 5 / 0.5 | as listed |
| `rate.maxPeers` (limiter table) | 10 000 |

Relay limits, `src/network/relay.ts`:

| Limit | Default |
|---|---|
| `maxReservations` | 64 |
| `reservationTtlMs` | 3 600 000 (1 h) |
| `dataLimitBytes` per circuit, per direction | 2 MiB (min `MAX_ENVELOPE_BYTES` + 128 KiB) |
| `durationLimitMs` per circuit | 120 000 |
| `maxInboundHopStreams` / `maxOutboundStopStreams` | 64 / 64 |

Seat limits, `packages/seednode/src/registry.ts`: `maxSeatsPerHub` 100, `maxSeatsTotal` 100 000, `globalGrantBurst` 20, `globalGrantsPerSec` 5.

Other caps: block size `MAX_BLOCK_BYTES` 1 MiB (`blockExchange.ts`); status report 2 KiB; peer cache `MAX_PEER_CACHE_ROWS` 1000 rows and `MAX_ENDPOINTS_PER_DID` 16 endpoints per DID (`peerCache.ts`).

libp2p's own relay defaults, for comparison: 15 reservations, 2 h TTL ([circuit-relay-v2 source](https://github.com/libp2p/js-libp2p/blob/main/packages/transport-circuit-relay-v2/src/index.ts)). `relay.ts` notes libp2p's data default of 128 KiB is below one envelope. Verified (F20): `DEFAULT_DATA_LIMIT = 1 << 17`, duration 2 min, 15 reservations, 2 h TTL.

A value outside its range stops start-up (`InvalidNodeLimits`, `InvalidRelayLimits`). Nothing is clamped.

### Target
- Browsers are clients only. They get a smaller set: no listeners, no relay server (the relay server "will not work in browsers", same circuit-relay source), no block server.
- Every Seednode listener (`/tls/ws`, TURN) falls under the same caps. A TURN server has its own quota and credentials (ADR-006); `rate` numbers for it are **not set**.
- A flood test proves each cap (goal 2 key result).

### Gap
- Fixed in code: H1 (`readFrame` in `b2bTransport.ts` joins chunks once, so it is linear) and M3 (a declared length over `maxBytes` is refused before the body is read). Still open: M1 (dial gate), M4 (DHT value size), M8 (seat grants for unknown keys). Each is a source change, not a spec change.
- No browser-side limit config.
- No limit on bytes relayed per Hub per day (a Hub can open many 2 MiB circuits). The numbers need an owner decision.

Review: approved (independent re-review, 2026-12-12, see spec-review.md)

---

## 7. Browser storage and keys

### Today
- `src/browser.ts` has no storage. Replay guard is in memory only.
- Node uses `better-sqlite3` for the outbound queue, peer cache, replay guard and seat registry. Keystore and blockstore use files (`identity/keystore.ts`, `storage/helia.ts`).
- Helia has an IndexedDB path written, untested (`STATUS.md`, P2P-020). Helia 7 cannot attach to our libp2p node (same row).
- The PWA UI uses IndexedDB for its offline queue (`STATUS.md`, UI-002). That is UI code, out of scope here.
- The Node keystore gives code a signer handle, never the private key (`libp2pKeyFromSigner`, PRINCIPLES rule 10).

### Target
- Storage behind an interface (PRINCIPLES rule 11): queue, replay guard, peer cache. Node = SQLite. Browser = IndexedDB, with OPFS as a possible later option (ADR-004, proposed).
- Browser keys: an Ed25519 key kept so page scripts cannot read the raw bytes. Rule 10 stays: code gets a `Signer`. WebCrypto support for Ed25519 in all target browsers is **UNVERIFIED** here. If it is missing, the fallback is a key wrapped by a non-extractable AES or ECDSA key; that is weaker and needs its own decision.
- Browser storage can be cleared by the user or the browser. Losing the key means losing the DID. A backup or recovery path is required before release.
- Same ceilings as Node (PRINCIPLES rule 6): row caps and age limits.

### Gap
- No browser storage backend. No interface split.
- No key storage design for the browser, and none for mobile.
- Persistence guarantees (the browser may evict data) are **UNVERIFIED** and not in this spec.

Review: approved (independent review, 2026-12-11, see spec-review.md)

---

## 8. Mobile runtime

### Today
Nothing. No Capacitor or React Native code, no test.

### Target
Choose one (ADR-005, proposed):
- **PWA / WebView (Capacitor)**: same code and limits as the browser client. Browser rules apply (no TCP, `/tls/ws` and WebRTC only).
- **React Native**: no Node APIs and no browser APIs. `@libp2p/webrtc` needs the `react-native-webrtc` peer dependency ([webrtc README](https://github.com/libp2p/js-libp2p/blob/main/packages/transport-webrtc/README.md)). Other parts (crypto, storage, `better-sqlite3`) are not checked.
- **Native Node-like runtime**: out of scope.

Mobile also has: background limits (sockets close when the app sleeps), network changes (Wi-Fi to cellular), and battery. How the reconnect watcher behaves there is **UNVERIFIED** and untested.

### Gap
- No owner decision on runtime.
- No device test plan.

Review: approved (independent review, 2026-12-11, see spec-review.md)

---

## 9. Open risks

| # | Risk | Where | Next step |
|---|---|---|---|
| R-1 | No browser libp2p node exists. The whole browser path is design only. | s.1, 2 | Goal 2 browser key result builds it; spec stays "proposed" until it passes. |
| R-2 | Seednode has no TLS listener or certificate plan. Browsers cannot dial it. | s.2, 3 | ADR-001, ADR-006. |
| R-3 | Single Seednode is a single point of failure for private Hubs. | s.4, 5 | ADR-003. |
| R-4 | Nothing is tested on a real network. All tests use 127.0.0.1. | s.3 | Goal 2 real-network key result, goal 4 matrix. |
| R-5 | No Seednode lookup for browsers. | s.4 | New protocol; needs a design and an ADR. |
| R-6 | UDP-blocked and 443-only cases are slow or fail in the chain. Timing numbers are not set. | s.3 | Measure, then set. |
| R-7 | Open review findings M1, M4, M5, M8 touch this spec's targets. H1, M3 are fixed in code and H3 mostly (primary key left); see s.4, 6. | s.4, 5, 6 | Source fixes, owned outside this doc. |
| R-8 | Browser key storage and recovery undefined. | s.7 | ADR-004 follow-up. |
| R-9 | Mobile runtime undecided. | s.8 | ADR-005, owner decision. |
| R-10 | Relay circuits last 120 s and 2 MiB. Long streams over relay will reset. | s.3, 6 | App must use short exchanges; check with the B2B flow. |
| R-11 | Facts marked UNVERIFIED below may be wrong. | all | Check against the pinned versions before an ADR is accepted. |
| R-12 | `turns:` on 443 may not work in Node: the default ICE backend (libjuice) is UDP only (F21). | s.3 | Browser only until a Node `turns:` test passes; the `/tls/ws` relay on 443 is the planned path (not proven; needs a TLS listener and a real-network test). ADR-006. |

Review: approved (independent re-review 2, 2026-12-12, see spec-review.md)

---

## libp2p facts

Checked 2026-12-10 against `main` branches. Pinned versions in `package.json` may differ: check the release notes of each package before relying on a detail.

| # | Fact | State | Source |
|---|---|---|---|
| F1 | TCP is not available in browsers. Transports listed: tcp, webrtc, websockets, webtransport. | Verified | [CONFIGURATION.md](https://github.com/libp2p/js-libp2p/blob/main/doc/CONFIGURATION.md) |
| F2 | WebRTC and WebTransport bring their own muxing. Yamux is the listed muxer; Noise is the listed encrypter (plaintext is "not for production"). | Verified | same |
| F3 | WebSockets: a `/tls/ws` multiaddr is dialed with `node.dial`. | Verified (example only) | [websockets README](https://github.com/libp2p/js-libp2p/blob/main/packages/transport-websockets/README.md) |
| F4 | js-libp2p WebTransport can dial only. It cannot listen, until Node has QUIC. | Verified | [webtransport README](https://github.com/libp2p/js-libp2p/blob/main/packages/transport-webtransport/README.md) |
| F5 | WebRTC (browser-to-browser or to Node) needs a circuit relay to carry the SDP. After the direct connection forms, the relay plays no part. A Noise handshake runs on top. | Verified | [webrtc README](https://github.com/libp2p/js-libp2p/blob/main/packages/transport-webrtc/README.md), [spec](https://github.com/libp2p/specs/blob/master/webrtc/webrtc.md) |
| F6 | WebRTC Direct needs no relay: the server listens on a public UDP port, the address holds a cert hash. Browsers can dial it, cannot listen. Node can listen. Hash changes on restart unless a datastore and keychain are set. v1 uses SDP munging that browsers are removing; v2 avoids it. | Verified | webrtc README |
| F7 | A browser cannot learn its public IP and port by Identify, because each connection uses a new port. STUN is the only browser mechanism. | Verified | [webrtc spec](https://github.com/libp2p/specs/blob/master/webrtc/webrtc.md) |
| F8 | The WebRTC spec says that for two non-browser nodes, hole punching with DCUtR over TCP or QUIC is the more efficient way. | Verified | same |
| F9 | DCUtR (`@libp2p/dcutr`) exists in js-libp2p. Its README example uses TCP. The protocol defines TCP and QUIC address handling only, with up to 3 attempts. | Verified | [dcutr README](https://github.com/libp2p/js-libp2p/blob/main/packages/protocol-dcutr/README.md), [DCUtR spec](https://github.com/libp2p/specs/blob/master/relay/DCUtR.md) |
| F10 | DCUtR works **in browsers**. | **Not supported today (independent review 2026-12-11).** js-libp2p's DCUtR code says it supports TCP only and dials only addresses the node's transports can dial. A browser has no TCP or QUIC and no public listen address (F7). No source states it in words. | [dcutr.ts](https://github.com/libp2p/js-libp2p/blob/main/packages/protocol-dcutr/src/dcutr.ts), [dcutr README](https://github.com/libp2p/js-libp2p/blob/main/packages/protocol-dcutr/README.md) |
| F11 | AutoNAT v2 exists (`@libp2p/autonat-v2`). It confirms whether our addresses are dialable. It does **not** do hole punching. | Verified | [autonat-v2 README](https://github.com/libp2p/js-libp2p/blob/main/packages/protocol-autonat-v2/README.md) |
| F12 | AutoNAT v2 works in browsers. | **Verified, narrow (independent review 2026-12-11).** The package is built and tested in Chrome, Firefox and web workers in CI. It is of little use in a browser, which has no dialable address. | [autonat-v2 package.json](https://github.com/libp2p/js-libp2p/blob/main/packages/protocol-autonat-v2/package.json) |
| F13 | Circuit relay v2 server: "will not work in browsers". The client transport works. Server defaults: 15 reservations, TTL 7 200 000 ms, default limits applied. | Verified | [circuit-relay-v2 source](https://github.com/libp2p/js-libp2p/blob/main/packages/transport-circuit-relay-v2/src/index.ts) |
| F14 | Circuit relay v2 limits are per connection: a duration (seconds) and a data cap per direction. The relay resets streams that pass them. Reservations must be refreshed by the client. A reservation dies if the client disconnects. | Verified | [circuit-v2 spec](https://github.com/libp2p/specs/blob/master/relay/circuit-v2.md) |
| F15 | `@libp2p/kad-dht` works in browsers. | **Verified, narrow (independent review 2026-12-11).** The package has a browser build entry and runs Chrome, Firefox and web-worker tests in CI. Our design still keeps browsers off the DHT. | [kad-dht package.json](https://github.com/libp2p/js-libp2p/blob/main/packages/kad-dht/package.json) |
| F16 | WebTransport support in Safari and Firefox. | **Verified (independent review 2026-12-11).** MDN compat data: Chrome 97, Firefox 114, Safari 26.4 (and iOS Safari). Safari support is very new. | [MDN browser-compat-data WebTransport.json](https://github.com/mdn/browser-compat-data/blob/main/api/WebTransport.json) |
| F17 | Mixed content: an HTTPS page cannot open plain `ws://`. | **Verified (independent review 2026-12-11).** MDN describes mixed-content blocking; websocket.org states browsers refuse ws:// from HTTPS pages. Not checked: the loopback exception (ws://localhost) in each browser. | [MDN Mixed content](https://developer.mozilla.org/en-US/docs/Web/Security/Defenses/Mixed_content), [websocket.org wss vs ws](https://websocket.org/reference/wss-vs-ws/) |
| F18 | Ed25519 in WebCrypto, in every target browser. | **Verified for the algorithm (independent review 2026-12-11).** MDN compat data: Chrome 137, Firefox 129, Safari 17 (iOS mirrors). Not checked: non-extractable Ed25519 keys and key storage in IndexedDB. | [MDN browser-compat-data SubtleCrypto.json](https://github.com/mdn/browser-compat-data/blob/main/api/SubtleCrypto.json) |
| F19 | UPnP / NAT-PMP service in js-libp2p and its browser support. | **Verified (independent review 2026-12-11).** `@libp2p/upnp-nat` exists. Under Node it tries UPnP for TCP listeners by default. NAT-PMP is off by default. Browsers cannot use it. Needs a non-loopback IPv4 listener and a UPnP router. Docs disagree on the export name (`uPnPNAT` vs `uPnPNATService`). | [CONFIGURATION.md](https://github.com/libp2p/js-libp2p/blob/main/doc/CONFIGURATION.md), [upnp-nat README](https://github.com/libp2p/js-libp2p/blob/main/packages/upnp-nat/README.md) |
| F20 | The 128 KiB per-circuit default of libp2p quoted in `relay.ts`. | **Verified (independent review 2026-12-11).** `DEFAULT_DATA_LIMIT = BigInt(1 << 17)` (128 KiB) and `DEFAULT_DURATION_LIMIT` 2 min. Reservation store 15, max reservation TTL 2 h. | [constants.ts](https://github.com/libp2p/js-libp2p/blob/main/packages/transport-circuit-relay-v2/src/constants.ts) |
| F21 | TURN over TLS (`turns:`) on port 443 works through the browser's `RTCPeerConnection` and Node's WebRTC stack. | **UNVERIFIED, evidence against in Node (independent review 2026-12-11).** Browsers: `turns:` is a defined scheme (MDN). Node: `@libp2p/webrtc` uses `node-datachannel`. Its default ICE backend libjuice supports UDP only, and libdatachannel's default build logs that TCP and TLS TURN are not supported and skips the server. Not confirmed: which backend the node-datachannel prebuilt binary uses. Test before ADR-006 is accepted. | [libjuice README](https://github.com/paullouisageneau/libjuice), [libdatachannel README](https://github.com/paullouisageneau/libdatachannel), [webrtc package.json](https://github.com/libp2p/js-libp2p/blob/main/packages/transport-webrtc/package.json), [MDN RTCPeerConnection](https://developer.mozilla.org/en-US/docs/Web/API/RTCPeerConnection/RTCPeerConnection) |
| F22 | `connectivity.libp2p.io` and `docs.libp2p.io` could not be fetched (certificate errors), so no claim here rests on them. | Note |  |
