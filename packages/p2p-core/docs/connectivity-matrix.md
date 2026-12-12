# sApps P2P connectivity matrix

Status: draft. Docs only. Written against master `7e3f2f9f`. Nothing was run or built to write it: every TESTED mark rests on a test file and test name read in the repo, not on a fresh run.

Companion to [connectivity-spec.md](connectivity-spec.md) (all 9 sections approved) and the ADRs in [adr/](adr/). Where this file and the spec differ, the difference is in "Conflicts" below.

## How to read it

Axes:
- **Device** (4): Seednode, desktop Hub (Node), browser, mobile.
- **Network the device sits on** (5): open/public IP, cone NAT, symmetric NAT, UDP blocked, only 443 open.
- **Transport** (7 rows, because the spec's "WebSockets" has two forms with different marks): TCP, WebSockets `/ws`, WebSockets `/tls/ws`, WebRTC, WebRTC-direct, WebTransport, circuit relay v2 via the Seednode.

4 devices x 5 networks x 7 transports = 140 cells. Each cell has exactly one mark.

What a cell asks:
- Rows TCP, `/ws`, `/tls/ws`, WebTransport, WebRTC-direct: can the device open a libp2p connection over that transport from that network? For client devices this is an outbound dial to a public listener (the Seednode). For the Seednode it is the reverse: can a client reach the Seednode on that transport when the Seednode's host is on that network.
- Row WebRTC: two private peers link up, signaling over a relay, ICE with STUN and TURN (spec s.2, F5).
- Row circuit relay: the device reaches, or is reached through, the Seednode's circuit relay. For a Hub the column is the Hub's own network.

Marks (exactly one per cell):
- **TESTED**: an automated test proves it. The test file and test name are given. "Loopback" means 127.0.0.1 on one machine, no real NAT, firewall or network (the spec's mark **S**). No cell is proven on a real network.
- **SUPPORTED-UNTESTED**: code enables it. No test covers it.
- **NOT SUPPORTED**: does not work today or cannot work. One-line reason and a link.
- **PLANNED**: an ADR says we will add it. All six ADRs have status "proposed", so a PLANNED mark is only as firm as its ADR.

Test paths are under `packages/`: `p2p-core/tests/`, `hub-node/tests/`, `seednode/tests/`.

---

## Seednode (always-on cloud/edge node)

The Seednode must have a public listen address (spec s.1, Target). Behind a cone or symmetric NAT it is not a supported deployment.

| Transport | Open/public IP | Cone NAT | Symmetric NAT | UDP blocked | Only 443 open |
|---|---|---|---|---|---|
| TCP | TESTED [T2] | NOT SUPPORTED [N1] | NOT SUPPORTED [N1] | SUPPORTED-UNTESTED [S1] | SUPPORTED-UNTESTED [S2] |
| WebSockets `/ws` | SUPPORTED-UNTESTED [S3] | NOT SUPPORTED [N1] | NOT SUPPORTED [N1] | SUPPORTED-UNTESTED [S3] | SUPPORTED-UNTESTED [S3] |
| WebSockets `/tls/ws` | PLANNED [P1] | NOT SUPPORTED [N1] | NOT SUPPORTED [N1] | PLANNED [P1] | PLANNED [P1] |
| WebRTC | NOT SUPPORTED [N11] | NOT SUPPORTED [N1] | NOT SUPPORTED [N1] | NOT SUPPORTED [N2] | NOT SUPPORTED [N2] |
| WebRTC-direct | NOT SUPPORTED [N3] | NOT SUPPORTED [N3] | NOT SUPPORTED [N3] | NOT SUPPORTED [N3] | NOT SUPPORTED [N3] |
| WebTransport | NOT SUPPORTED [N4] | NOT SUPPORTED [N4] | NOT SUPPORTED [N4] | NOT SUPPORTED [N4] | NOT SUPPORTED [N4] |
| Circuit relay v2 (server) | TESTED [T3] | NOT SUPPORTED [N1] | NOT SUPPORTED [N1] | SUPPORTED-UNTESTED [S1] | SUPPORTED-UNTESTED [S2] |

## Desktop Hub (Node)

A desktop client and a Hub are the same code (spec s.1). A Hub behind NAT cannot be dialed directly; it is reached through the relay row.

| Transport | Open/public IP | Cone NAT | Symmetric NAT | UDP blocked | Only 443 open |
|---|---|---|---|---|---|
| TCP | TESTED [T1] | SUPPORTED-UNTESTED [S5] | SUPPORTED-UNTESTED [S5] | SUPPORTED-UNTESTED [S1] | SUPPORTED-UNTESTED [S2] |
| WebSockets `/ws` | SUPPORTED-UNTESTED [S3] | SUPPORTED-UNTESTED [S3] | SUPPORTED-UNTESTED [S3] | SUPPORTED-UNTESTED [S3] | SUPPORTED-UNTESTED [S3] |
| WebSockets `/tls/ws` | PLANNED [P1] | PLANNED [P1] | PLANNED [P1] | PLANNED [P1] | PLANNED [P1] |
| WebRTC | TESTED [T4] | SUPPORTED-UNTESTED [S6] | SUPPORTED-UNTESTED [S6] | NOT SUPPORTED [N2] | NOT SUPPORTED [N2] |
| WebRTC-direct | NOT SUPPORTED [N3] | NOT SUPPORTED [N3] | NOT SUPPORTED [N3] | NOT SUPPORTED [N3] | NOT SUPPORTED [N3] |
| WebTransport | NOT SUPPORTED [N4] | NOT SUPPORTED [N4] | NOT SUPPORTED [N4] | NOT SUPPORTED [N4] | NOT SUPPORTED [N4] |
| Circuit relay v2 (client) | TESTED [T3] | TESTED [T3] | TESTED [T3] | SUPPORTED-UNTESTED [S1] | SUPPORTED-UNTESTED [S2] |

## Browser

There is no libp2p node in the browser build (spec s.1 Gap, R-1). `tests/browserBundle.test.ts` proves only that the browser entry bundles without Node modules; it proves no connection, so it backs no cell here.

| Transport | Open/public IP | Cone NAT | Symmetric NAT | UDP blocked | Only 443 open |
|---|---|---|---|---|---|
| TCP | NOT SUPPORTED [N6] | NOT SUPPORTED [N6] | NOT SUPPORTED [N6] | NOT SUPPORTED [N6] | NOT SUPPORTED [N6] |
| WebSockets `/ws` | NOT SUPPORTED [N7] | NOT SUPPORTED [N7] | NOT SUPPORTED [N7] | NOT SUPPORTED [N7] | NOT SUPPORTED [N7] |
| WebSockets `/tls/ws` | PLANNED [P1] | PLANNED [P1] | PLANNED [P1] | PLANNED [P1] | PLANNED [P1] |
| WebRTC | NOT SUPPORTED [N8] | NOT SUPPORTED [N8] | NOT SUPPORTED [N8] | NOT SUPPORTED [N8] | NOT SUPPORTED [N8] |
| WebRTC-direct | NOT SUPPORTED [N9] | NOT SUPPORTED [N9] | NOT SUPPORTED [N9] | NOT SUPPORTED [N9] | NOT SUPPORTED [N9] |
| WebTransport | NOT SUPPORTED [N10] | NOT SUPPORTED [N10] | NOT SUPPORTED [N10] | NOT SUPPORTED [N10] | NOT SUPPORTED [N10] |
| Circuit relay v2 (client) | PLANNED [P1] | PLANNED [P1] | PLANNED [P1] | PLANNED [P1] | PLANNED [P1] |

## Mobile

No mobile code exists (spec s.8). ADR-005 proposes Capacitor (a WebView), which follows browser rules. The owner has not decided; if the owner picks React Native, this table must be redone.

| Transport | Open/public IP | Cone NAT | Symmetric NAT | UDP blocked | Only 443 open |
|---|---|---|---|---|---|
| TCP | NOT SUPPORTED [N6] | NOT SUPPORTED [N6] | NOT SUPPORTED [N6] | NOT SUPPORTED [N6] | NOT SUPPORTED [N6] |
| WebSockets `/ws` | NOT SUPPORTED [N7] | NOT SUPPORTED [N7] | NOT SUPPORTED [N7] | NOT SUPPORTED [N7] | NOT SUPPORTED [N7] |
| WebSockets `/tls/ws` | PLANNED [P2] | PLANNED [P2] | PLANNED [P2] | PLANNED [P2] | PLANNED [P2] |
| WebRTC | NOT SUPPORTED [N8] | NOT SUPPORTED [N8] | NOT SUPPORTED [N8] | NOT SUPPORTED [N8] | NOT SUPPORTED [N8] |
| WebRTC-direct | NOT SUPPORTED [N9] | NOT SUPPORTED [N9] | NOT SUPPORTED [N9] | NOT SUPPORTED [N9] | NOT SUPPORTED [N9] |
| WebTransport | NOT SUPPORTED [N10] | NOT SUPPORTED [N10] | NOT SUPPORTED [N10] | NOT SUPPORTED [N10] | NOT SUPPORTED [N10] |
| Circuit relay v2 (client) | PLANNED [P2] | PLANNED [P2] | PLANNED [P2] | PLANNED [P2] | PLANNED [P2] |

---

## Evidence and reasons

### TESTED (all loopback: 127.0.0.1, one machine, no NAT, no firewall)

- **[T1]** `p2p-core/tests/node.test.ts` > "two nodes in one process" > "connect over TCP with Noise and Yamux, and both see the connection". Two Node libp2p nodes over `/ip4/127.0.0.1/tcp/0`. Also `p2p-core/tests/b2bTransport.test.ts` > "sending and receiving over a libp2p stream" > "delivers a signed message: the receiver announces it and the sender is told it was accepted".
- **[T2]** `seednode/tests/seednode.test.ts` > "startSeednode" > "a real Hub buys a block over libp2p; the count and the DID survive a restart". A Hub dials a Seednode listening on `/ip4/127.0.0.1/tcp/0`.
- **[T3]** `p2p-core/tests/relay.test.ts` > "client reaches the Hub through the Seednode" > "the Hub advertises only a circuit address, and the client cannot dial it directly" and "connect() by DID gets through on the Seednode step, and the Hub sees the client's peer id". The Hub has no listen address, so there is no direct path; the client gets through the Seednode relay. Repeated 10 of 10 by `hub-node/tests/hubRelay.test.ts` > "a Hub started with startHub, behind a Seednode" > "run %i: the client reaches it by DID through the Seednode and gets a B2B ack". Limits are covered by relay.test.ts > "cuts a payload that is over the circuit data limit".
  Why this covers cone and symmetric NAT: both block inbound dials to the Hub, which is the condition the test creates. No NAT device was simulated. The outer links to the Seednode are plain TCP on loopback.
- **[T4]** `p2p-core/tests/webrtcUpgrade.test.ts` > "Hub listens for WebRTC behind its Seednode slot" > "a dial through the circuit /webrtc address gives a direct, unlimited link that carries a B2B ack". Seednode + 2 Hubs with no direct listen address; Hub A dials `<seednode>/p2p-circuit/webrtc/p2p/<B>`, signalling runs over the limited relay connection, and the resulting connection has no relay limits and carries a B2B ack. Also "connect() by DID completes a peer-store style `<seednode>/p2p-circuit/webrtc` address with the target peer" and "when the WebRTC dial fails, the relay path still works". Run 5 of 5. Loopback only: ICE uses host candidates on 127.0.0.1, no STUN, no TURN, no NAT.

### SUPPORTED-UNTESTED

- **[S1]** TCP and relay use no UDP, so UDP blocking should not touch them. No test blocks UDP. In the chain (`nat.ts`) the WebRTC steps wait for their time limit first, then the relay step runs (spec s.3, R-6).
- **[S2]** Any `listenAddrs` or `seednodeEndpoints` entry may use port 443 over plain TCP. No test uses it. The spec's planned 443 path is `/tls/ws` (spec s.3, ADR-006): see [P1]. Plain TCP on 443 passes a port-only firewall, not one that inspects TLS.
- **[S3]** `node.ts` loads `webSockets()` with no options, so plain `/ws` is enabled. Every test listens on TCP only. Spec s.2: plain `/ws` is for tests and LAN only.
- **[S5]** An outbound TCP dial to a public Seednode needs no help from the NAT type. No test runs behind a NAT. An inbound direct dial to a NATed Hub fails: use the relay row.
- **[S6]** A Hub with a Seednode slot now listens on `<seednode>/p2p-circuit/webrtc` (`createNode` with `reserveOnSeednodes`, C3 fixed), so the WebRTC upgrade path exists. Proven only on loopback ([T4]). Behind a cone NAT it needs STUN; behind a symmetric NAT it needs TURN, and none is configured by default (spec s.3). No test runs behind a NAT.

### NOT SUPPORTED

- **[N1]** A Seednode must be publicly reachable: [spec s.1 Target](connectivity-spec.md). Nothing in code maps a port for it (UPnP/NAT-PMP is not wired, [F19](connectivity-spec.md)).
- **[N2]** WebRTC needs UDP, which a UDP-blocked network denies ([spec s.3](connectivity-spec.md)). On a 443-only network the same reason holds for Seednode and Hub: ICE needs UDP ports other than 443, and `turns:` on 443 is unverified in Node with evidence against it ([F21](connectivity-spec.md), [R-12](connectivity-spec.md), [ADR-006](adr/006-turn-over-tls.md)). The 443 path is the `/tls/ws` relay: see [P1].
- **[N3]** `@libp2p/webrtc` is loaded, but no WebRTC-direct listener exists. [Spec s.2 Today](connectivity-spec.md); [ADR-001](adr/001-browser-transport.md) keeps it out of `node.ts` and treats it as an optional upgrade; [F6](connectivity-spec.md). It needs a public UDP port, so it would also fail on UDP-blocked and 443-only networks.
- **[N4]** WebTransport is not imported ([spec s.2 Today](connectivity-spec.md)). js-libp2p WebTransport can dial but cannot listen in Node ([F4](connectivity-spec.md)), so the Seednode could not host it. ADR-001 keeps it out. A Node or browser client could only dial a listener that does not exist.
- **[N6]** TCP does not exist in browsers or WebViews: [F1](connectivity-spec.md), [ADR-005](adr/005-mobile-runtime.md).
- **[N7]** A page served over HTTPS cannot open plain `ws://` ([F17](connectivity-spec.md)); plain `/ws` is for tests and LAN only ([spec s.2](connectivity-spec.md)). There is also no browser libp2p node ([R-1](connectivity-spec.md)).
- **[N8]** Not built: no browser libp2p node ([R-1](connectivity-spec.md)). [ADR-001](adr/001-browser-transport.md) lists WebRTC via relay only as an optional upgrade "added only after a test shows a need", so no decision says we will add it. It also needs UDP ([N2]). DCUtR does not work in browsers ([F10](connectivity-spec.md), [ADR-002](adr/002-hole-punching.md)).
- **[N9]** Browsers can dial WebRTC-direct ([F6](connectivity-spec.md)), but the Seednode has no such listener ([N3]) and there is no browser node.
- **[N10]** No browser node, and the Seednode cannot listen on WebTransport ([N4], [F4](connectivity-spec.md)). Safari support is also very new ([F16](connectivity-spec.md)).

- **[N11]** Seednode only. `@libp2p/webrtc` 7.0.5 listens only on addresses with `/webrtc`, and the Seednode has no `/webrtc` listen address, so no WebRTC listener starts on it. A Seednode with a public IP is also not a private peer that needs WebRTC. (The Hub side was fixed: see C3 and [T4].)

### PLANNED

- **[P1]** `/tls/ws` on port 443 from the Seednode, then relay to the Hub: [ADR-001](adr/001-browser-transport.md) option 1 (status: proposed), and [ADR-006](adr/006-turn-over-tls.md) option 3 for a Node client on a 443-only network. Needs a domain, a TLS certificate, a TLS listener (`node.ts` sets no `https` option for `webSockets()`), and a browser node factory (spec s.2 Gap). The browser relay cells also ride the relay limits of 2 MiB and 120 s per circuit (spec s.3, R-10). It passes UDP-blocked and 443-only networks because it runs over TCP.
- **[P2]** Mobile inherits the browser path: [ADR-005](adr/005-mobile-runtime.md) (status: proposed, needs the owner), which relies on ADR-001 and ADR-004.

---

## Conflicts

Spec versus code, or this file versus other documents. None changes a mark above.

- **C1. Spec "S" and this file's TESTED.** The spec marks "supported and passing a test, but only on loopback" as **S**. This file calls that TESTED and adds "loopback". Same fact, different word. No cell is TESTED on a real network.
- **C2. `/wss` in tests, `/tls/ws` in the spec. Resolved-cosmetic.** `p2p-core/tests/nat.test.ts` builds Seednode endpoints as `/dns4/.../tcp/443/wss/p2p/...`; the spec and ADR-001 write `/tls/ws`. `@multiformats/multiaddr` 13.0.3 accepts both forms for the same transport (matrix review). The tests use a spy node and never dial it. No cell changes.
- **C3. WebRTC listening on a Hub. Fixed (branch `fix/hub-webrtc-listen`).** The default reservation address was `<seednode>/p2p-circuit` with no `/webrtc`, so `@libp2p/webrtc` 7.0.5 never started a listener. `createNode` (`node.ts`) now also listens on `webrtcCircuitListenAddr` (`relay.ts`), `<seednode>/p2p-circuit/webrtc`, when `reserveOnSeednodes` is set; the plain `/p2p-circuit` listen stays as fallback. The signalling protocol `/webrtc-signaling/0.0.1` is registered by `@libp2p/webrtc` with `runOnLimitedConnection: true`, so no relay limit changed. `withPeer` (`nat.ts`) now appends the target peer to a peer-store address ending in `/p2p-circuit/webrtc`; without that the dial reached the Seednode and the M7 check refused it. Hub cells: open IP TESTED [T4]; cone and symmetric NAT SUPPORTED-UNTESTED [S6]. The Seednode cell stays NOT SUPPORTED [N11].
- **C4. 443-only path.** Spec s.3 and ADR-006 name `/tls/ws` as the 443 path. Code also allows plain TCP on 443 ([S2]). Not a contradiction. The spec does not mention it.
- **C5. ADR status.** Every PLANNED cell rests on an ADR whose status is "proposed". ADR-005 still needs the owner.
- **C6. Spec header.** The spec says it was written against master `f25a25d9`. Later edits (relay reservation in `startHub`, `hubRelay.test.ts`) are in the text. This matrix was checked against `7e3f2f9f`.

---

## Counts

Per device (35 cells each):

| Device | TESTED | SUPPORTED-UNTESTED | NOT SUPPORTED | PLANNED | Total |
|---|---|---|---|---|---|
| Seednode | 2 | 7 | 23 | 3 | 35 |
| Desktop Hub | 5 | 13 | 12 | 5 | 35 |
| Browser | 0 | 0 | 25 | 10 | 35 |
| Mobile | 0 | 0 | 25 | 10 | 35 |
| **All** | **7** | **20** | **85** | **28** | **140** |

Unknown cells: **0**. No cell is blank, "?" or "unknown".

What the counts say: 7 cells are proven, all on loopback. 20 are enabled in code and unproven. 28 depend on a proposed ADR. The real-network key results (goal 2 real TURN, goal 4 hostile-network run) are what would move cells from SUPPORTED-UNTESTED to TESTED.

Review: approved (independent re-review 2, 2026-12-12, see spec-review.md)
