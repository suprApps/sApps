# ADR-003: Multiple Seednodes

Status: proposed

Review: approved (independent review, 2026-12-11). Code claims hold (node.ts maps seednodeEndpoints to circuit listen addrs, nat.ts uses Promise.any). Note: startHub never sets reserveOnSeednodes, so the Hub-side reservation is wired only in tests; add that to the work list.

## Context
One Seednode is the only relay and bootstrap point in tests. If it is down, a private Hub cannot be reached, and a browser cannot start ([spec s.4, 5](../connectivity-spec.md)). `seednodeEndpoints` in config is already a list, and `nat.ts` and `node.ts` already loop over it. The mesh must keep working with no controller (goal 3), so the Seednodes must not become a central controller either.

## Options
1. **One Seednode.** Cheapest. Single point of failure.
2. **Several independent Seednodes, client lists them all.** A Hub reserves a slot on each. A client tries them in order. No Seednode-to-Seednode protocol. Seat counts live in each Seednode's own SQLite, so seat data would differ per node.
3. **Seednodes that share state (replicated registry).** More moving parts and a new protocol.

## Decision (proposed)
Option 2. Config lists N Seednodes. A Hub keeps a reservation on each reachable one. Seat acknowledgements go to one Seednode that the Hub is configured for; no replication in this step. The number N is an owner choice (suggest 2 for the first real test).

## Consequences
- `reserveOnSeednodes` already creates one circuit listen address per endpoint; each Seednode counts toward `maxReservations` (64) on its own.
- The relay step in `nat.ts` already dials every Seednode in parallel (`Promise.any`). Losing dials are not aborted (review M7).
- Seat counts per Hub are per Seednode. Billing must know this (outside this layer).
- Needs a failover test in the model (goal 4 milestone 3): dead Seednode skipped, queue not lost.

## Links
- [circuit-v2 spec](https://github.com/libp2p/specs/blob/master/relay/circuit-v2.md)
- [circuit-relay-v2 source](https://github.com/libp2p/js-libp2p/blob/main/packages/transport-circuit-relay-v2/src/index.ts)
- `packages/p2p-core/src/network/nat.ts`, `node.ts`, `relay.ts`

## Addendum: directory and connection code v2
Status: proposed. Adds no replication. It answers "how does a Hub find a Seednode from a code that holds only the key".
- **Code.** `SEED-XXXX-...` is Crockford base32 of the Seednode's Ed25519 key plus a 3-byte checksum (`network/connectionCode.ts`). No address, so it is stable for the life of the key.
- **Record.** Each Seednode signs `{did, peerId, addrs, seq, issuedAt, expiresAt}` with its own key (`network/addrRecord.ts`). Lifetime 24 h, re-published every 8 h and whenever the tunnel address changes. `seq` is the clock in ms, so it rises across restarts.
- **Directory.** `/sapps/addr/1.0.0` on every Seednode: `AddrPut` (store) and `AddrGet` (serve). Each Seednode publishes to the directory peers in its config plus its `seednodeEndpoints`; a Hub asks the directory peers in its config plus its Seednodes. A directory peer holds records in memory only and cannot forge one. Limits on by default: 3 KiB frames, one record per DID, 7-day maximum lifetime, per-peer rate (burst 10, 0.5/s), stream caps, 2000 records.
- **Not DHT.** The kad DHT in the stack is for Hub peer records and needs a connected peer set; a Hub with only a code has none. A direct ask to known Seednodes works with one reachable directory peer and is easy to test.
- **Hub checks.** Signature, expiry, key equals the code's key, `seq` not lower than one seen, public-DNS `tls/ws` addresses only. On a failed dial the Hub looks up again (`SeednodeLink`), and `hub-node` looks up at every start.
- **Default.** `DEFAULT_DIRECTORY_PEERS` is the owner's Seednode, `/dns4/seed.daup.co.za/tcp/443/tls/ws/p2p/12D3KooWEwdwL4ZB6cuiFtDskE2eko5GEUQXCAENeZ5DF1DgHbR5` (owner decision, 2026-12-15). Used when a config has no `directoryPeers` field; `[]` means none. A Seednode skips its own entry.
- **Open.** A running Hub heals at its next start, not mid-run (relay keeper change, not done).
