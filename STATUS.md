# Build status by wave

Plan: tasks in one wave can run in parallel; a wave starts after the one before it.
Specs: `.kiro/specs/<package>/tasks.md` (workspace `workspace-member-ideate`).

Legend: âœ… done (code + tests, CI green) Â· ðŸŸ¡ partial (code exists, gap noted) Â· â¬œ not started

Keep this file current: change a row in the same commit that finishes the task.
Work so far has not followed wave order. ERP, tenancy and dispatch ran ahead of the network waves (3, 4).

## Wave summary

| Wave | Focus | Done | Open |
|---|---|---|---|
| 0 | Scaffolds | 3 of 3 | none |
| 1 | Core primitives | 5 of 6 | UI-004 partial |
| 2 | Identity, network base, DB consumers | 3 of 5 | P2P-003; TEN-021 partial |
| 3 | Network layer | 1 of 4 | P2P-011, P2P-012, P2P-020 |
| 4 | Storage policy + seats | 1 of 3 | P2P-021, P2P-022 |
| 5 | Dispatch + async seats | 2 of 3 | TEN-020 |
| 6 | Public API, ERP scaffold, UI stores | 1 of 3 | P2P-040; UI-003 partial |
| 7 | ERP schemas, BYO scaffold, VerticalGate | 7 of 8 | UI-010 partial |
| 8 | ERP logic, BYO registry, UI shell | 7 of 11 | BYO-010, BYO-030, UI-002, UI-011 |
| 9 | ERP hardening, BYO dispatch, UI views | 1 of 12 | see table |
| 10 | Gateway, consumer UI, hardening | 0 of 7 | all |
| 11 | Activity log, UI hardening | 0 of 4 | all |
| 12 | Final hardening | 0 of 2 | all |

## Tasks

| Wave | Task | Status | Evidence / gap |
|---|---|---|---|
| 0 | P2P-001 scaffold | âœ… | `133f025` |
| 0 | TEN-001 scaffold | âœ… | `133f025` |
| 0 | UI-001 scaffold | âœ… | `133f025` (no tests yet) |
| 1 | P2P-002 DID + keystore | âœ… | `44fcad5` |
| 1 | P2P-030 event bus | âœ… | `692950f` |
| 1 | P2P-031 JSON-LD validator | âœ… | `9a03254` |
| 1 | TEN-002 DB schema | âœ… | migrations in `hub-tenancy` |
| 1 | TEN-003 pricing formula | âœ… | `seats.ts`, `seats.test.ts` |
| 1 | UI-004 service stubs | ðŸŸ¡ | only `stores/hub.ts`; no tests |
| 2 | P2P-003 HNS + ENS | â¬œ | no resolver code |
| 2 | P2P-010 libp2p node | âœ… | `1e50b3e` |
| 2 | P2P-032 outbound queue | âœ… | `9a1cd7d` |
| 2 | TEN-010 lifecycle FSM | âœ… | `ac5acc7` |
| 2 | TEN-021 agentConfig storage | ðŸŸ¡ | `agent/agentConfig.ts` exists; no test mentions it |
| 3 | P2P-011 DHT discovery | â¬œ | next in the network path |
| 3 | P2P-012 NAT traversal | â¬œ | ICE servers are passed to WebRTC, no fallback chain |
| 3 | P2P-020 Helia storage | â¬œ | `storage/index.ts` is empty |
| 3 | TEN-011 Hub provisioning | âœ… | `de16ba9` |
| 4 | P2P-021 block policy | â¬œ | |
| 4 | P2P-022 Filecoin stub | â¬œ | |
| 4 | TEN-012 seat roster | âœ… | `1688004` |
| 5 | P2P-033 dispatch pipeline | âœ… | `84947b6`; replay guard, addressee check added later |
| 5 | TEN-013 async seat unlock | âœ… | `ff894ad` |
| 5 | TEN-020 billing cycle | â¬œ | no billing-cycle code |
| 6 | P2P-040 public API | â¬œ | |
| 6 | ERP-001 erp-domain scaffold | âœ… | `61cf300` |
| 6 | UI-003 stores + bus subscriber | ðŸŸ¡ | `stores/hub.ts` only; no bus subscriber |
| 7 | ERP-002 B2B routing | âœ… | `a30734e` |
| 7 | ERP-010 P2I schemas | âœ… | `e5a064f` |
| 7 | ERP-020 BOM schemas | âœ… | `89444aa` |
| 7 | ERP-030 P2P schemas | âœ… | `784b73c` |
| 7 | ERP-040 O2C schemas | âœ… | `c261e3b` |
| 7 | ERP-050 supply chain schemas | âœ… | `b889041` |
| 7 | BYO-001 scaffold | âœ… | `packages/byo-agent` |
| 7 | UI-010 VerticalGate | ðŸŸ¡ | component exists; Playwright gating test missing |
| 8 | ERP-011 P2I logic | âœ… | `dbeb66e`, `44eeed2` |
| 8 | ERP-021 BOM cost roll-up | âœ… | `3369bd2` |
| 8 | ERP-031 P2P workflow | âœ… | `db3ff0c` |
| 8 | ERP-041 O2C workflow | âœ… | `98179bb` |
| 8 | ERP-051 supply chain logic | âœ… | `353df59`, `dc2e031` |
| 8 | BYO-002 tool manifest + filter | âœ… | `manifest.ts`, `manifest.test.ts` |
| 8 | BYO-010 endpoint validation | â¬œ | |
| 8 | BYO-020 assembleAgentContext | âœ… | `assemble.ts`, `contextAudit.test.ts` |
| 8 | BYO-030 typed errors | â¬œ | |
| 8 | UI-002 PWA shell | â¬œ | |
| 8 | UI-011 hub shell layout | â¬œ | |
| 9 | ERP-060 projection audit | âœ… | `a484f8c`; consumer order, invoice, shipment views |
| 9 | ERP-061 cross-hub roundtrip | ðŸŸ¡ | PO round trip in `crossHubPo.test.ts`; O2C and custody round trips not in this suite |
| 9 | BYO-011 registration lifecycle | â¬œ | |
| 9 | BYO-031 dispatcher | â¬œ | |
| 9 | UI-012 sync badge + conflict | ðŸŸ¡ | `SyncBadge.svelte` only; no conflict panel |
| 9 | UI-013 onboarding wizard | â¬œ | |
| 9 | UI-020 P2I views | â¬œ | |
| 9 | UI-021 BOM tree | â¬œ | |
| 9 | UI-022 P2P views | â¬œ | |
| 9 | UI-023 O2C views | â¬œ | |
| 9 | UI-024 supply chain timeline | â¬œ | |
| 9 | UI-030 consumer shell | â¬œ | |
| 10 | BYO-032 full gateway | â¬œ | |
| 10 | BYO-040 HTTPS client | â¬œ | |
| 10 | UI-031 EatOut app | â¬œ | |
| 10 | UI-032 catalogue | â¬œ | |
| 10 | UI-040 agent chat panel | â¬œ | |
| 10 | P2P-041 P2P hardening | â¬œ | |
| 10 | TEN-030 tenancy hardening | â¬œ | |
| 11 | BYO-050 activity log | â¬œ | |
| 11 | UI-050 accessibility audit | â¬œ | |
| 11 | UI-051 type safety check | â¬œ | |
| 11 | UI-052 consumer privacy suite | â¬œ | |
| 12 | BYO-060 BYO-Agent hardening | â¬œ | |
| 12 | BYO-061 vertical gating suite | â¬œ | |

## Work outside the wave list

CI (typecheck, migration drift, coverage, gitleaks, audit) Â· `@sapps/hub-node` `startHub` Â· keystore-backed custody signing Â· SQLite replay guard Â· addressee check Â· hub-tenancy migrations Â· zod 4 / vitest 4 / vite 8 upgrade.

## Critical path

P2P-001 âœ… â†’ P2P-002 âœ… â†’ P2P-010 âœ… â†’ P2P-011/012 â¬œ â†’ P2P-033 âœ… â†’ ERP-001 âœ… â†’ ERP-002 âœ… â†’ ERP-031/051 âœ… â†’ BYO-032 â¬œ â†’ BYO-060 â¬œ

The open step on the path is P2P-011/012. After that it is the BYO-Agent gateway.
