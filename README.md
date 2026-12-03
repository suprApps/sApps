# sApps

**Local-first P2P SME business platform**

sApps is a peer-to-peer business platform for South African SMEs. Each business runs a Hub — a local Node.js process or browser PWA with a private SQLite database. Hubs discover each other via a Kademlia DHT, authenticate with DIDs, and replicate business data peer-to-peer using Automerge CRDTs. No centralized cloud; no shared PostgreSQL. All business logic stays local; cross-Hub transactions are signed JSON-LD B2B messages.

## Architecture

```
┌────────────────────────────────────────────────────────────┐
│  Hub (local Node.js process / browser PWA)                 │
├────────────────────────────────────────────────────────────┤
│  UI (SvelteKit SPA)                                        │
│  - Dashboard shell + ERP views (vertical-aware)            │
│  - Consumer-facing routes (EatOut, public catalogue)       │
│  - PWA offline shell (service worker + IndexedDB prefs)    │
├────────────────────────────────────────────────────────────┤
│  BYO-Agent layer (OpenAI-compatible tool calling)          │
│  - Per-Hub agent endpoint (owner-supplied API key)         │
│  - Tool manifest (capability gating per vertical)          │
│  - Context projection (no cost/margin/PII in agent prompt) │
├────────────────────────────────────────────────────────────┤
│  ERP Domain (pure business logic + SQLite)                 │
│  - P2I (Plan-to-Inventory)                                 │
│  - BOM (Bill of Materials)                                 │
│  - P2P (Procure-to-Pay)                                    │
│  - O2C (Order-to-Cash)                                     │
│  - Supply Chain Tracking                                   │
│  - Real Estate (Lease/Property management)                 │
├────────────────────────────────────────────────────────────┤
│  Hub Tenancy (billing, seat enforcement, lifecycle)        │
│  - R100/5-seat block pricing                               │
│  - Lifecycle FSM: draft → active → suspended → terminated  │
│  - Seat roster (DID-based users)                           │
├────────────────────────────────────────────────────────────┤
│  P2P Core (libp2p, DID, DHT, NAT traversal, Helia/IPFS)   │
│  - Identity: did:key, did:web, did:hns                     │
│  - Network: libp2p + @libp2p/kad-dht + @libp2p/webrtc      │
│  - Block storage: Helia (IPFS successor)                   │
│  - Messaging: JSON-LD B2B envelopes, GossipSub dispatch    │
└────────────────────────────────────────────────────────────┘
```

## Monorepo Structure

```
sApps/
├── packages/
│   ├── p2p-core/            libp2p node, DID, DHT, NAT traversal, Helia
│   ├── hub-tenancy/         Billing, seat enforcement, lifecycle FSM
│   ├── erp-domain/          P2I, BOM, P2P, O2C, Supply Chain, Real Estate
│   ├── byo-agent/           OpenAI-compatible agent integration
│   ├── shared-schemas/      Zod schemas + TypeScript types (single source of truth)
│   └── ui/                  SvelteKit SPA (Hub dashboard + consumer routes)
├── pnpm-workspace.yaml
├── package.json
├── tsconfig.json
└── README.md
```

## Verticals

| Vertical | P2I | BOM | P2P | O2C | Supply Chain |
|---|---|---|---|---|---|
| **Reseller**     | —   | —   | ✅  | ✅  | ✅ |
| **Manufacturer** | ✅  | ✅  | ✅  | ✅  | ✅ |
| **Farm**         | ✅  | partial | ✅ | ✅ | ✅ |
| **Eatery**       | partial | recipe | ✅ | ✅ | — |
| **Workshop**     | —   | job-card | ✅ | ✅ | — |
| **Real Estate**  | —   | —   | ✅  | lease | — |

## Pricing

```
seats_billed = ceil(active_seat_count / 5)
monthly_charge_ZAR = seats_billed × R100
```

- 1–5 users: R100/month (1 block)
- 6–10 users: R200/month (2 blocks)
- 11–15 users: R300/month (3 blocks)
- Consumers are **never** billed.

## Key Technologies

| Layer | Stack |
|---|---|
| P2P transport | libp2p, @libp2p/kad-dht, @libp2p/webrtc, Helia |
| Identity | @noble/curves (Ed25519), did:key, Handshake (HNS) |
| Local persistence | SQLite (better-sqlite3 / wa-sqlite), drizzle-orm |
| CRDT sync | Automerge |
| Validation | zod (every domain object has a zod schema) |
| UI | SvelteKit (SPA/SSG mode), Tailwind CSS v4, lucide-svelte |
| Agent protocol | OpenAI-compatible tool calling (zod → JSON Schema) |

## Setup

1. **Prerequisites:** Node.js ≥20, pnpm ≥8
2. **Install dependencies:**
   ```sh
   pnpm install
   ```
3. **Build all packages:**
   ```sh
   pnpm build
   ```
4. **Run tests:**
   ```sh
   pnpm test
   ```
5. **Start the UI dev server:**
   ```sh
   cd packages/ui && pnpm dev
   ```

## daup Migration

sApps is a re-architecture of the daup prototype codebase. Key salvage items:

| Salvaged from daup | Now in sApps |
|---|---|
| `daup-trade/domain/fsm.ts` | `packages/erp-domain/src/order-to-cash/fsm.ts` |
| `daup-property/domain/money.ts` | `packages/shared-schemas/src/money.ts` |
| `daup-property/domain/dates.ts` | `packages/erp-domain/src/shared/dates.ts` |
| `daup-eateries/core/store.ts` (pure functions) | `packages/erp-domain/src/order-to-cash/` |
| `daup-core-p2p/envelope.ts` | `packages/p2p-core/src/messaging/` (refactored) |
| `daup-mcp-servers/McpModule` interface | `packages/byo-agent/src/tools/manifest.ts` |

**Discarded:** All Next.js, React, tRPC, Prisma, PostgreSQL, Cloudflare Worker code. The daup architecture was centralized (shared Postgres, cloud-deployed) and never connected the P2P layer to the ERP apps. sApps is local-first, offline-first, and P2P-native from day one.

Audit document: `.kiro/specs/daup-audit.md`

## Next Steps

Wave 0 (scaffolding) is complete. Begin Wave 1:
- **TASK-P2P-001:** Scaffold `packages/p2p-core` with identity module stubs
- **TASK-TEN-001:** Scaffold `packages/hub-tenancy` with lifecycle FSM
- **TASK-ERP-001:** Add Automerge + dispatch pattern to `erp-domain`
- **TASK-BYO-001:** Add agent registration schema to `byo-agent`
- **TASK-UI-001:** Add SvelteKit route structure + `<VerticalGate>`

Full task list: `.kiro/specs/*/tasks.md`

## License

(To be determined — private commercial project)

---

**Built with Kiro Crew** · sApps Lead Product Architect: ideate
