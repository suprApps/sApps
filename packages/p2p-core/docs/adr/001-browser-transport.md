# ADR-001: Browser transport

Status: proposed

Review: approved (independent review, 2026-12-11). Every code claim holds (relay 2 MiB / 120 s, no TLS listener, node.ts imports tcp). Option 2 unverified note is now settled: WebTransport is in Firefox 114 and Safari 26.4 (see spec F16).

## Context
A browser cannot use TCP and cannot listen. It can dial WebSockets, WebTransport, and WebRTC. Today the Seednode has no TLS listener, so a browser cannot reach it ([spec s.2](../connectivity-spec.md)). The Seednode must also work when only port 443 is open.

## Options
1. **`/tls/ws` (secure WebSocket) to the Seednode, relay to the Hub.** Runs over TCP, so it passes UDP-blocked networks and 443-only firewalls. Needs a DNS name and a TLS certificate. Dial example is in the websockets README.
2. **WebTransport.** Dial-only in js-libp2p; no listener in Node until Node has QUIC. Uses UDP, so it fails when UDP is blocked. Browser support (Safari, Firefox): unverified.
3. **WebRTC Direct.** No relay for signaling; needs a public UDP port and a cert hash that changes on restart unless a datastore and keychain are set. UDP only. Browsers can dial it.
4. **WebRTC via relay.** Needs a relay first (so option 1 anyway), then tries a direct link. Good for later traffic, not for first contact.

## Decision (proposed)
Use option 1 as the one required browser path. Treat options 2 to 4 as optional upgrades, added only after a test shows a need. Do not make any UDP transport a requirement.

## Consequences
- The Seednode needs a domain, a certificate, and a `/tls/ws` listener on 443. Certificate renewal becomes an operations task.
- Browser traffic to a private Hub rides the relay: limited to `dataLimitBytes` (2 MiB) and `durationLimitMs` (120 s) per circuit (`relay.ts`).
- The browser build needs its own node factory without `@libp2p/tcp`.
- WebTransport and WebRTC Direct stay out of `node.ts` until a later ADR.

## Links
- [websockets README](https://github.com/libp2p/js-libp2p/blob/main/packages/transport-websockets/README.md)
- [webtransport README](https://github.com/libp2p/js-libp2p/blob/main/packages/transport-webtransport/README.md)
- [webrtc README](https://github.com/libp2p/js-libp2p/blob/main/packages/transport-webrtc/README.md)
- [CONFIGURATION.md](https://github.com/libp2p/js-libp2p/blob/main/doc/CONFIGURATION.md)
