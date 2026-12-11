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
