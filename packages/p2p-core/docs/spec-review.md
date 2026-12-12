# Connectivity spec: independent review

Reviewer: p2p-core (did not write the spec). Date: 2026-12-11. Base: master `ae8ab1ab`.
Scope: docs only. Code read, nothing built or run. Web sources are linked in the spec's facts table.

Result: **4 of 9 sections approved. 5 need changes.** ADRs: 5 approved, 1 (ADR-006) needs changes.

Checked and correct (all sections): every number in section 6 against `limits.ts`, `relay.ts`, `registry.ts`; status 2 KiB / 60 s / 5 s; monitor 1000 targets, 3 misses; retry delays 2, 4, 8, 16 s and 5 attempts; B2B 10 s read and ack; replay 7 days; record skew 5 min; 16 endpoints of 512 chars; NAT chain order and "never throws".

## Verdicts

| Section | Verdict |
|---|---|
| 1 Roles and environments | changes needed |
| 2 Transport per environment | approved |
| 3 NAT and firewall cases | changes needed |
| 4 Discovery and bootstrap | changes needed |
| 5 Failure and recovery | approved |
| 6 Limits and abuse | changes needed |
| 7 Browser storage and keys | approved |
| 8 Mobile runtime | approved |
| 9 Open risks | changes needed |

## Problems and fixes

### 1. Roles and environments
- Claim: "A Seednode and a Hub differ only by options (`relayServer`, `reserveOnSeednodes`)." Code: `seednode.ts` always passes `relayServer`. `reserveOnSeednodes` is used only in `tests/relay.test.ts`. `startHub` never sets it. So a real Hub never reserves a relay slot today.
- Fix: add to Gap: "`startHub` does not request a relay reservation; only tests do." This matters for key result "client reaches Hub through the Seednode".

### 2. Transport per environment: approved
- Notes, no blocker: the mixed-content mark is now verified (F17); say that the loopback exception (`ws://localhost`) is not covered. Pinned `@libp2p/webrtc ^7.0.5`: the README read is from `main`, which names `webRTC()` and `webRTCDirect()`; check the 7.x README before coding.

### 3. NAT and firewall cases
- Claim (Target table, "Only 443 open"): path "TURN over TLS on 443 (ADR-006)". Evidence: `@libp2p/webrtc` in Node uses `node-datachannel`. Its default ICE backend libjuice is UDP only, and libdatachannel's default build skips TCP/TLS TURN servers (F21). `nat.ts` counts `turns:` as TURN (`isTurn`) but the Node dial may never use it.
- Fix: mark the cell "unverified in Node; browser only"; keep `/tls/ws` relay on 443 as the proven path. Add a Node `turns:` test to the real-network plan.
- Claim: "Hub advertises LAN addresses; it does not learn if it is reachable." Plausible (no AutoNAT in `node.ts`) but not tested. Reword as "may advertise".
- Add to Gap: `startHub` does not reserve a relay slot (see section 1).
- Fact F10 settled as "not supported": the text "Hole punching (DCUtR) is ADR-002" is fine.

### 4. Discovery and bootstrap
- Gap says review H3 (cache poisoning by `hubId`) is open. `peerCache.ts` now replaces rows by DID (`DELETE ... WHERE did = ?`, `INSERT OR IGNORE`), caps rows at `MAX_PEER_CACHE_ROWS` = 1000 and endpoints at 16 per DID. The primary key is still `(hubId, multiaddr)`. Fix: state what is done (replace by DID, 1000 row cap) and what is left (primary key; eviction by age only, see the `shortcut:` comment).
- Target says kad-dht in browsers is "UNVERIFIED". It is verified narrowly (F15): the package builds and is tested in browsers. Fix: replace with "runs in browsers; we keep browsers off the DHT by design (ADR-003)". Cheap walks from a browser remain a design reason, not a support gap.
- The review file with H/M ids is not in the repo, so open or closed status cannot be checked for M4. Link the review document.

### 5. Failure and recovery: approved
- All numbers match. Wording only: "Hub must renew" and "Hub renews before expiry" describe what the libp2p circuit relay client already does; say "the node's relay client renews". Not blocking.

### 6. Limits and abuse
- Gap lists H1 (quadratic `readFrame`) and M3 (block size before read) as open. `readFrame` in `b2bTransport.ts` now joins chunks once (linear) and refuses a declared length over `maxBytes` before reading the body. Fix: mark H1 and M3 as fixed in code, or say which part remains.
- Text: "libp2p's data default of 128 KiB ... not re-verified." Now verified (F20): `DEFAULT_DATA_LIMIT = 1 << 17`, duration 2 min, 15 reservations, 2 h TTL. Fix: drop "not re-verified".
- Missing from the Today list: `MAX_PEER_CACHE_ROWS` 1000 and `MAX_ENDPOINTS_PER_DID` 16 (`peerCache.ts`).

### 7. Browser storage and keys: approved
- All code claims hold. Note: Ed25519 WebCrypto is now verified for Chrome 137, Firefox 129, Safari 17 (F18). The text still says UNVERIFIED; update at the next edit. Non-extractable Ed25519 keys remain unverified, so the "weaker fallback" paragraph stays valid.

### 8. Mobile runtime: approved
- `react-native-webrtc` is an optional peer dependency of `@libp2p/webrtc` (confirmed in its package.json). Other statements are marked unchecked, which is honest.

### 9. Open risks
- R-7 lists H1, H3, M3 as open. See sections 4 and 6.
- Add risk: Node `turns:` support (F21), and Hub relay reservation not wired in `startHub`.
- R-11 is fine. Update "Facts marked UNVERIFIED" once the table changes.

## Facts

| Fact | Result | Source |
|---|---|---|
| F10 DCUtR in browsers | Not supported: code is TCP-only, no browser TCP | [dcutr.ts](https://github.com/libp2p/js-libp2p/blob/main/packages/protocol-dcutr/src/dcutr.ts) |
| F12 AutoNAT v2 in browsers | Verified narrow: tested in browsers in CI; little use | [package.json](https://github.com/libp2p/js-libp2p/blob/main/packages/protocol-autonat-v2/package.json) |
| F15 kad-dht in browsers | Verified narrow: browser build and CI tests | [package.json](https://github.com/libp2p/js-libp2p/blob/main/packages/kad-dht/package.json) |
| F16 WebTransport | Verified: Firefox 114, Safari 26.4, Chrome 97 | [MDN BCD](https://github.com/mdn/browser-compat-data/blob/main/api/WebTransport.json) |
| F17 ws:// from https | Verified | [MDN](https://developer.mozilla.org/en-US/docs/Web/Security/Defenses/Mixed_content), [websocket.org](https://websocket.org/reference/wss-vs-ws/) |
| F18 Ed25519 WebCrypto | Verified: Chrome 137, Firefox 129, Safari 17 | [MDN BCD](https://github.com/mdn/browser-compat-data/blob/main/api/SubtleCrypto.json) |
| F19 UPnP / NAT-PMP | Verified: Node only, UPnP default, NAT-PMP off | [CONFIGURATION.md](https://github.com/libp2p/js-libp2p/blob/main/doc/CONFIGURATION.md) |
| F20 relay data default | Verified: 128 KiB, 2 min | [constants.ts](https://github.com/libp2p/js-libp2p/blob/main/packages/transport-circuit-relay-v2/src/constants.ts) |
| F21 TURN over TLS 443 | Still unverified; evidence says no in Node default build | [libjuice](https://github.com/paullouisageneau/libjuice) |

Limits of this review: pinned package versions were not installed, so facts come from `main` branches. The H/M review ids could not be matched to a file.

## ADRs

| ADR | Verdict |
|---|---|
| 001 browser transport | approved |
| 002 hole punching | approved |
| 003 multiple Seednodes | approved (add: `startHub` never reserves) |
| 004 browser storage | approved |
| 005 mobile runtime | approved |
| 006 TURN over TLS | changes needed (Node `turns:` support, F21) |

## Re-review (2026-12-12)

Reviewer: p2p-core, second pass, did not write or fix these sections. Base: master `9d322c2` (PR #65 included). Docs only: code read, nothing built or run. The `hubRelay.test.ts` "10 of 10" is read from the test structure (`it.each` of 10 runs), not re-run.

Result: **7 of 9 sections approved. Sections 3 and 9 need changes, and ADR-006 needs changes.** One error is shared by all three.

| Section | Verdict |
|---|---|
| 1 Roles and environments | approved |
| 3 NAT and firewall cases | changes needed |
| 4 Discovery and bootstrap | approved |
| 6 Limits and abuse | approved |
| 9 Open risks | changes needed |
| ADR-006 | changes needed |

### The shared error: "the `/tls/ws` relay on 443 is the proven path"
- Where: s.3 table row "Only 443 open" (Status column); s.9 R-12; ADR-006 Decision.
- Claim: a Node client on a 443-only network is served by the `/tls/ws` relay on 443, "proven".
- Code and spec: no source file has `/tls/ws`, `wss` or a TLS listener. `node.ts` calls `webSockets()` with no TLS options. The spec itself says "The Seednode has no `/tls/ws` listener, no certificate story" (s.2 Gap) and R-2 says browsers cannot dial it. `hubRelay.test.ts` and `relay.test.ts` use `127.0.0.1` TCP. So the relay is proven on loopback TCP only; 443 and TLS are untested.
- My first review asked for this wording ("keep `/tls/ws` relay on 443 as the proven path"). That was my error; the fix copied it. Correct wording: "the intended path; relay is proven on loopback TCP only; the `/tls/ws` listener does not exist yet (R-2)".

### 1. Roles and environments: approved
- Fix asked: say `startHub` does not reserve. Done, and updated to the new truth: `startHub` sets `reserveOnSeednodes` when `seednodeEndpoints` is not empty (`startHub.ts`: `config.network.seednodeEndpoints.length > 0`), `core.ts` waits up to `natTimeouts.seednodeMs` (`waitForRelayReservation`, 50 ms poll) and emits `BusError` with event `relay-reservation` on failure. All match.
- `hubRelay.test.ts`: Hub has `listenAddrs: []`, asserts every address contains `/p2p-circuit`, a B2B purchase order is acknowledged, the client `connect` returns `via === "seednode"`, 10 runs. Claim matches.
- Not blocking: "libp2p reserves on every endpoint it can reach" is untested (the test uses one Seednode; the spec says only one is modeled). Soften at the next edit.

### 3. NAT and firewall cases: changes needed
- Fix asked and done: "unverified in Node; browser only" on the TURN cell; "may advertise" LAN addresses; startHub gap; Node `turns:` test added (R-12). The `withPeer` note is true (`nat.ts`: a `/p2p-circuit` address gets `/p2p/<target>` appended).
- Wrong: "`/tls/ws` relay on 443 is the proven path". See the shared error.
- Not blocking: the mark "S" in the Status column is never defined.

### 4. Discovery and bootstrap: approved
- kad-dht wording now matches F15 and ADR-003.
- H3: `peerCache.ts` matches: `DELETE ... WHERE did = ?`, `INSERT OR IGNORE`, `MAX_PEER_CACHE_ROWS` 1000, `MAX_ENDPOINTS_PER_DID` 16, primary key `(hubId, multiaddr)`, `shortcut:` comment on age-only eviction. "Mostly fixed" is accurate.
- M4: I could not link the review file because it does not exist in the repo; saying so is correct. Only `PRINCIPLES.md` carries the ids. Note: s.4 says M4 status is "not checkable" while s.6 and R-7 say "still open". The code supports "open": `validatePeerRecord` in `discovery.ts` runs `JSON.parse` with no byte cap first. Make the three places say the same at the next edit.

### 6. Limits and abuse: approved
- Every number matches `limits.ts`, `relay.ts`, `registry.ts`, `blockExchange.ts` (`MAX_BLOCK_BYTES` 1 MiB), `status.ts`, `peerCache.ts`.
- H1 and M3: `readFrame` keeps chunks and joins once; it throws on a declared length over `maxBytes` before reading the body. "Fixed in code" is true. The `blockExchange.ts` reply path also goes through `readFrame` with a cap.
- "not re-verified" is gone; F20 is cited. Peer cache caps added to the list.
- Not checked: M8 ("seat grants for unknown keys") cannot be mapped to code without the review file; it is carried as open.

### 9. Open risks: changes needed
- R-7 now matches s.4 and s.6 (H1, M3 fixed; H3 mostly). R-12 added as asked. The "hub reservation not wired" risk is correctly dropped (fixed in PR #65).
- Wrong: R-12 says the `/tls/ws` relay on 443 "is the proven path". It contradicts R-2 in the same table. See the shared error.

### ADR-006: changes needed
- Fix asked and done: option 2 limited to browsers, Node `turns:` unverified (F21), a Node test in the plan, status still `proposed`. Relay caps (2 MiB, 120 s) match `relay.ts`.
- Wrong: the Decision calls option 3 "the proven path for a Node client on a 443-only network". See the shared error.
## Re-review 2 (2026-12-12)

Scope: commit a61974b (443 wording). Checked against 
ode.ts, elay.ts, 
at.ts, core.ts, startHub.ts. A search of all src files for 	ls, wss, 443 finds no TLS listener. 
ode.ts calls webSockets() with no TLS options. So the relay is proven on loopback TCP only.

### 3. NAT and firewall cases: changes needed
- Fixed: the "Only 443 open" row now says "planned path (not proven; needs a TLS listener and a real-network test)". TURN over TLS stays "unverified in Node, browser only". The new bullet (443 relay untested, add after the TLS listener exists, R-2) is true.
- Still wrong (same kind of error): row "No NAT, public IP" lists "direct TCP or `/tls/ws`" with status "S (loopback test only)". Only loopback TCP is tested. /tls/ws is not tested and has no listener. Fix: mark the status "direct TCP: S (loopback). `/tls/ws`: untested, no listener (R-2)".
- Still open from re-review 1: the mark "S" is not defined in "How to read the marks". Define it.

### 9. Open risks: approved
- R-12 now says "planned path (not proven; ...)". It agrees with R-2 and with section 3. Nothing else in the table contradicts the code.

### ADR-006: approved
- The Decision now says "planned path ... (not proven; it needs a TLS listener and a real-network test)". Node 	urns: stays unverified (F21). Status is still proposed. Relay caps match elay.ts.

### Result
8 of 9 sections approved. Only section 3 needs one more edit.

### Re-review 3 (2026-12-12)

Checked commit 483f9ac and all of section 3 against 
at.ts, elay.ts, 
ode.ts, core.ts, startHub.ts.

- "No NAT, public IP" row: now "TCP: S (loopback test only). `/tls/ws`: planned, no TLS listener in code today". True: no source file has a TLS listener or wss; tests dial 127.0.0.1.
- Mark "S" is defined in "How to read the marks" and fits how the section uses it.
- Rest of section 3 re-read: chain steps, WrongPeer, unOnLimitedConnection: true, withPeer, relay caps (2 MiB, 120 s, minimum MAX_ENVELOPE_BYTES + 128 KiB) and "Not in code" (DCUtR, AutoNAT, UPnP) all match the code. 443 and 	urns: wording stays "planned" and "unverified". Nothing new is wrong.

Verdict: section 3 approved. 9 of 9 sections approved.


## Matrix review (2026-12-12)

Reviewer: independent (did not write the matrix). Reviewed `connectivity-matrix.md` at commit 3d72214 against the approved spec, ADR-001..006, `network/node.ts`, `relay.ts`, `nat.ts`, `startHub.ts`, `seednode.ts`, `config.ts`, `browser.ts`, and the six test files the TESTED cells name. Nothing was run. The `@libp2p/webrtc` 7.0.5 and `@multiformats/multiaddr` 13.0.3 sources in `node_modules` were read.

**Verdict: changes needed.** 4 cells are wrong. The other 136 hold.

### Wrong cells (4)

All four are marked SUPPORTED-UNTESTED ("code enables it") but the default code does not enable them.

| Device | Network | Transport | Mark now | Problem |
|---|---|---|---|---|
| Seednode | Open/public IP | WebRTC | SUPPORTED-UNTESTED [S4] | Seednode config has no `/webrtc` listen address and `startSeednode` adds none. The row means "two private peers link up", and a Seednode with a public IP is not one. |
| Desktop Hub | Open/public IP | WebRTC | SUPPORTED-UNTESTED [S4] | Default Hub gets no WebRTC listener (see C3 below). |
| Desktop Hub | Cone NAT | WebRTC | SUPPORTED-UNTESTED [S4] | Same. |
| Desktop Hub | Symmetric NAT | WebRTC | SUPPORTED-UNTESTED [S6] | Same, and TURN is also untested. |

Suggested fix: mark them NOT SUPPORTED by default ("no `/webrtc` listen address is built; add one by hand in `listenAddrs`") or add a test that proves a WebRTC link. Counts then become TESTED 6, SUPPORTED-UNTESTED 18, NOT SUPPORTED 88, PLANNED 28 (total 140).

### Checks that passed

1. TESTED (6 cells): every named test exists with the quoted name (`node.test.ts` line 116, `b2bTransport.test.ts` 103, `seednode.test.ts` 67, `relay.test.ts` 97 and 105 and 136, `hubRelay.test.ts` 55 with 10 runs). All listen on `/ip4/127.0.0.1/tcp/0`; the matrix says loopback. Hub relay on cone and symmetric NAT: no NAT is simulated, the test only has no direct path. The matrix says so, and spec s.3 uses the same wording ("relay: tested on loopback"). Accepted.
2. SUPPORTED-UNTESTED, the other 18: `/ws` (`webSockets()` loaded in `node.ts`), TCP, and relay client or server rows are enabled in code. `listenAddrs` and `seednodeEndpoints` take any string, so port 443 over TCP works.
3. NOT SUPPORTED: reasons are true and link to spec findings or ADRs. No browser libp2p node (`browser.ts` says "Not here yet"). WebRTC-direct and WebTransport are not imported in `node.ts`. Minor: Hub on a 443-only network cites N5 (`turns:`), but the Seednode on 443-only cites N2 (UDP). Use one reason for both; N2 is the plainer one.
4. PLANNED: all rest on ADR-001 option 1, ADR-006 option 3 and ADR-005. All six ADRs have status "proposed", as the matrix says.
5. Counts: per device I re-counted from the tables: Seednode 2/8/22/3, Hub 4/14/12/5, Browser 0/0/25/10, Mobile 0/0/25/10. They add to 140. 0 unknown cells.

### C2 (`/wss` in tests vs `/tls/ws` in spec): real, cosmetic

`nat.test.ts` lines 20, 233 use `/tcp/443/wss/p2p/...`. Spec and ADR-001 write `/tls/ws`. In `@multiformats/multiaddr` 13.0.3 both `wss` and `tls`+`ws` exist, and the `WebSocketsSecure` matcher accepts both. So the same libp2p transport takes either, but the text form differs. The tests use a spy node and never dial it. No cell changes. Fix: use `/tls/ws` in the tests, or write once in the spec that `/wss` is the old name.

### C3 (default Hub reservation address has no `/webrtc`): real

`circuitListenAddr` returns `<seednode>/p2p-circuit`, and `startHub` passes `reserveOnSeednodes` with nothing else. In `@libp2p/webrtc` 7.0.5, `listenFilter` keeps only addresses that match the `WebRTC` matcher, which needs a `/webrtc` part. The `Circuit` matcher is `not(webrtc)`. So `/p2p-circuit` alone does not match and no WebRTC listener starts. A hand-written `<seednode>/p2p-circuit/webrtc` in `listenAddrs` would match. The matrix hedged this as "unverified"; it is now verified from the source (not by a run). It is the cause of the 4 wrong cells above, so the hedge in C3 is not enough: the cells must change. Not run, so the exact libp2p behaviour on a real dial is still unproven.

Review: changes needed (this section).


### Matrix re-review (2026-12-12)

Checked `git show 8671151` (on top of daabaf3) and the whole matrix again. Docs and tables only; nothing was run.

**Verdict: approved.** The 4 wrong cells are fixed and no new error was found.

1. The 4 cells (Seednode open IP WebRTC; Hub open IP, cone, symmetric WebRTC) are now NOT SUPPORTED [N11]. N11 matches what I found: `@libp2p/webrtc` 7.0.5 listens only on `/webrtc` addresses, the default Hub address is `<seednode>/p2p-circuit`, the Seednode has no `/webrtc` listen address. It also names TURN untested for symmetric NAT and the code change needed.
2. N2 now covers WebRTC on UDP-blocked and 443-only for both Seednode and Hub. The mixed N2 and N5 reasons are gone.
3. S4, S6 and N5 are removed and nothing still points to them. Every tag used in a cell has exactly one definition.
4. C2 is "resolved-cosmetic" and C3 is "confirmed", both correct.
5. My own count, parsed from the 4 tables (140 cells, 0 cells with no valid mark): Seednode 2 / 7 / 23 / 3, Hub 4 / 11 / 15 / 5, Browser 0 / 0 / 25 / 10, Mobile 0 / 0 / 25 / 10. Total TESTED 6, SUPPORTED-UNTESTED 18, NOT SUPPORTED 88, PLANNED 28 = 140. This matches the matrix. Unknown cells: 0.
6. The 6 TESTED cells and the PLANNED cells are unchanged from my first review and still hold.

Minor, not blocking: the Conflicts intro still says "None changes a mark above", but C3 changed four marks. N11 sits after a blank line in the NOT SUPPORTED list.

### Matrix re-review 2 (2026-12-12, WebRTC)

Checked `git show 85c5986` (code) and `git show 01a32af` (matrix), and ran `tests/webrtcUpgrade.test.ts` once: 4 of 4 pass.

**Verdict: approved.** No wrong cell.

1. T4 holds. The test has a Seednode and two Hubs with no direct listen address. Hub A dials `<seednode>/p2p-circuit/webrtc/p2p/<B>`. It asserts `conn.limits` is undefined (not a relay link), the remote address contains `/webrtc`, and a B2B frame gets an "accepted" answer. Hub B's handler also records an unlimited `/webrtc` connection. The answer comes from a small test handler, not the production dispatcher. It proves the link carries a B2B-protocol frame, and the matrix wording is fair for a loopback cell.
2. S6 is true. `createNode` adds the `/webrtc` listen address for every Seednode when `reserveOnSeednodes` is set, whatever the NAT. No test runs behind a NAT. S6 says so and names STUN (cone) and TURN (symmetric).
3. N11 is true for the Seednode: it has no `/webrtc` listen address, and a public node needs no WebRTC. It now names the Seednode only.
4. My count of all 140 cells: Seednode 2 / 7 / 23 / 3, Hub 5 / 13 / 12 / 5, Browser 0 / 0 / 25 / 10, Mobile 0 / 0 / 25 / 10. Total 7 TESTED, 20 SUPPORTED-UNTESTED, 85 NOT SUPPORTED, 28 PLANNED = 140. Matches the matrix. Unknown cells: 0.
5. Reason codes: N11 is used once (Seednode open IP). S6 is used twice, T4 five times. N1 and N2 are still right for their cells. No code is unused or wrong.

Minor, not blocking: the Conflicts intro says "None changes a mark above", but C3 changed marks. Reword it when the file is next edited.
