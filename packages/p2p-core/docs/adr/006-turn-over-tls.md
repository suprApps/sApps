# ADR-006: TURN over TLS

Status: proposed

Review: approved (independent re-review 2, 2026-12-12, see spec-review.md)

## Context
On a network where only port 443 is open, or where UDP is blocked, plain TURN over UDP fails. `nat.ts` already counts `turn:` and `turns:` URLs as TURN servers (`isTurn`). ICE servers come from config and are never hard-coded. ([spec s.3](../connectivity-spec.md))

## Options
1. **Plain TURN only (UDP 3478).** Fails on UDP-blocked and 443-only networks.
2. **TURN over TLS on 443 (`turns:`).** Passes strict firewalls. Needs a certificate and a TURN server on a host. Cost: relayed traffic is paid at the TURN host.
3. **Skip TURN, rely on the Seednode relay over `/tls/ws`.** No extra server. The relay has caps (2 MiB, 120 s per circuit) and WebRTC cannot use it for media paths.

## Decision (proposed)
Run option 2 for the real-network test **in browsers only**, with credentials that expire (not static passwords in config). In Node, `turns:` on 443 is **unverified**: the default libjuice ICE backend of node-datachannel is UDP only (spec F21), so the `/tls/ws` relay on 443 (option 3) is the planned path for a Node client on a 443-only network (not proven; it needs a TLS listener and a real-network test). Option 3 also stays the last step of the chain, as today. A Node `turns:` test is part of the real-network plan; until it passes, no document may call that path working. Choosing and hosting the TURN server is an owner decision. Whether `turns:` on 443 works through the browser stack is unverified; for Node the evidence is against it. Both must be tested first.

## Consequences
- `config.iceServers` gets a `turns:` entry; no code change in `nat.ts` is expected.
- Credentials are secrets: keep them out of code and logs.
- The TURN host needs its own abuse limits; no numbers are set here.
- The chain's TURN step is a retry of WebRTC with TURN in the ICE list, not a forced relay (`nat.ts` header). That limit stays.

## Links
- [webrtc spec, STUN section](https://github.com/libp2p/specs/blob/master/webrtc/webrtc.md)
- [webrtc README](https://github.com/libp2p/js-libp2p/blob/main/packages/transport-webrtc/README.md)
- `packages/p2p-core/src/network/nat.ts`
