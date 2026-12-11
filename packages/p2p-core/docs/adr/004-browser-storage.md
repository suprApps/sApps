# ADR-004: Browser storage backend

Status: proposed

Review: approved (independent review, 2026-12-11). 30 s skew (schema.ts), 7 day replay window and the browser.ts scope are correct. Ed25519 in WebCrypto exists in Chrome 137, Firefox 129, Safari 17 (spec F18); non-extractable keys remain unverified.

## Context
Node code stores the outbound queue, peer cache, replay guard and seat rows in `better-sqlite3`, and keys and blocks in files. The browser entry (`src/browser.ts`) has only an in-memory replay guard. Helia has an IndexedDB path that is written but untested (`STATUS.md`). ([spec s.7](../connectivity-spec.md))

## Options
1. **IndexedDB.** Available in all browsers and in WebViews. Async. Simple key-value use is enough for the queue, cache and replay guard.
2. **OPFS with SQLite compiled to WebAssembly.** Gives the same SQL as Node. Larger bundle; browser and worker constraints (**unverified** here).
3. **Memory only.** Loses the queue and replay record on reload. Breaks "acknowledge only what took effect" across restarts (PRINCIPLES rule 3).

## Decision (proposed)
Option 1. Put queue, replay guard and peer cache behind small interfaces (PRINCIPLES rule 11). Node keeps SQLite. Browser uses IndexedDB. Keep the same row caps and age limits as Node (rule 6). For keys: a `Signer` handle only (rule 10). Whether Ed25519 keys can be non-extractable in every target browser is unverified; decide the key fallback in a follow-up ADR.

## Consequences
- `SqliteReplayGuard` and the queue need an interface and a second implementation, then tests that run against both.
- The browser may evict stored data. Losing the key means losing the DID: a backup path is needed before release.
- A replay guard that loses data can let an old message in again: the 7-day replay record is gone after eviction. The 30 s future-timestamp check does not stop old messages. Accept or reduce this risk.
- `tests/browserBundle.test.ts` must keep passing.

## Links
- `packages/p2p-core/src/browser.ts`, `STATUS.md` (P2P-020, P2P-040)
- [CONFIGURATION.md](https://github.com/libp2p/js-libp2p/blob/main/doc/CONFIGURATION.md)
