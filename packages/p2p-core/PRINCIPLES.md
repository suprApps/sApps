# p2p-core principles

Rules for every change in `packages/p2p-core` and `packages/seednode`.
Each rule comes from the code as it is, or from a review finding (in brackets).

## Trust

1. **Trust only what was proven.** The peer is the one the Noise handshake proved, and the sender is the one whose signature checks out. A DID, `hubId` or address written in a message is a claim, never an identity. [H3, M7]
2. **Verify before you record.** Nothing is written (replay claim, nonce, cache row, DB row) until the signature and addressee checks pass. A forged copy must never use up a real message's slot. [M6]
3. **Acknowledge only what took effect.** "Accepted" goes back only after the message was handled. If a handler fails, the sender is told to retry. [H2]
4. **Give the same answer for "missing" and "not allowed".** A peer must not learn what exists by asking.

## Limits

5. **Bound everything at the edge.** Every input from the network has a cap on size, time, count and rate. Check the size before reading the whole input, not after. [H1, M2, M3, M4]
6. **Every store has a ceiling.** Caches, queues, replay logs and seat rows have a row cap and an age limit. [H3, L5, M8]
7. **Work per byte stays linear.** No buffer gets re-copied per chunk, and no full scan runs per message. [H1, L4]

## Network

8. **Dial only public addresses** unless a config flag allows private ones. Check that the peer you reached is the peer you asked for. [M1, M7]
9. **Fail closed and quietly.** A handler never throws into the network. It answers with a fixed reason code, never internal details. [L10]

## Keys

10. **Keys stay in the keystore.** Code gets a signer handle, never the private key. A key is never overwritten. Key names are checked before they touch the file system. [M9]

## Code shape

11. **Inject what talks to the world.** Transport, database and clock are passed in, so tests run with no network.
12. **Two entries, kept apart.** `.` is for Node and `./browser` is for the browser. A test keeps Node code out of the browser bundle.
13. **Typed errors.** Each failure is a named error class or a literal `code`, never a bare string.
14. **Every fix ships with the test that would have caught it.**
15. **Stay in scope.** P2P layer only: DID, libp2p, DHT, NAT, Helia, B2B transport schemas. Never touch ERP, UI, billing or agent code.
