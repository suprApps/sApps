# ADR-005: Mobile runtime

Status: proposed (needs the owner)

Review: approved (independent review, 2026-12-11). The react-native-webrtc optional peer dependency is confirmed in the @libp2p/webrtc package.json.

## Context
There is no mobile code and no decision. ([spec s.8](../connectivity-spec.md))

## Options
1. **Installable web app (PWA) only.** No app store. Same code as the browser. Background sockets are limited by the OS.
2. **Capacitor (WebView wrapper).** Same code as the browser, with an app store package. Browser rules apply: no TCP, `/tls/ws` and WebRTC only.
3. **React Native.** No Node or browser APIs. `@libp2p/webrtc` needs the `react-native-webrtc` native module. Crypto, storage and the rest are not checked.

## Decision (proposed)
Option 2 (or 1 if the owner wants no store release), because it reuses the browser path from ADR-001 and ADR-004 with no extra transport work. Do not start option 3 until the browser path passes its test.

## Consequences
- Mobile adds no new transport. It inherits every browser gap.
- Needs a plan for sleep, network change and battery; untested.
- Key storage on mobile is a separate question (OS keystore through a plugin: unverified).

## Links
- [webrtc README, React Native section](https://github.com/libp2p/js-libp2p/blob/main/packages/transport-webrtc/README.md)
- [CONFIGURATION.md](https://github.com/libp2p/js-libp2p/blob/main/doc/CONFIGURATION.md)
