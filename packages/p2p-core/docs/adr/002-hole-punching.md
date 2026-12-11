# ADR-002: Hole punching on or off

Status: proposed

Review: approved (independent review, 2026-12-11). Code claims hold. Option 3 is now answered: js-libp2p DCUtR is TCP-only, so it does not work in browsers (spec F10).

## Context
Relay is the only upgrade path in code today (`nat.ts`). Every relayed byte costs the Seednode bandwidth and is capped at 2 MiB and 120 s per circuit. DCUtR could move traffic to a direct link. ([spec s.3](../connectivity-spec.md))

## Options
1. **Off.** Keep the chain: direct/STUN, TURN, relay. Simple. The Seednode carries all traffic from NATed Hubs.
2. **On for Node peers (`@libp2p/dcutr`).** The package exists and its protocol covers TCP and QUIC addresses, with 3 attempts. Needs Identify and observed addresses. Works only if both sides' NATs allow it; fails on symmetric NAT.
3. **On for browsers.** Whether DCUtR works in browsers is unverified. A browser has no TCP or QUIC. Browser-to-peer direct links come from WebRTC, not DCUtR.

## Decision (proposed)
Start with option 1 (off). Re-open after the real-network test (goal 2, real TURN) shows how often relay is the only path and how much it costs. If relay load is a problem, add option 2 for Node peers, behind a config flag, with AutoNAT v2 to learn reachability. Do not plan for option 3.

## Consequences
- No new dependency now. The relay limits in `relay.ts` stay the capacity limit.
- The Seednode must be sized for all private-Hub traffic.
- Symmetric NAT results do not change either way: TURN or relay.
- AutoNAT v2 does not punch holes (its README says so); it is a separate small decision.

## Links
- [dcutr README](https://github.com/libp2p/js-libp2p/blob/main/packages/protocol-dcutr/README.md)
- [DCUtR spec](https://github.com/libp2p/specs/blob/master/relay/DCUtR.md)
- [autonat-v2 README](https://github.com/libp2p/js-libp2p/blob/main/packages/protocol-autonat-v2/README.md)
- [WebRTC spec](https://github.com/libp2p/specs/blob/master/webrtc/webrtc.md)
