# Build status by wave

Plan: tasks in one wave can run in parallel; a wave starts after the one before it.
Specs: `.kiro/specs/<package>/tasks.md` (workspace `workspace-member-ideate`).

Legend: ÃƒÆ’Ã‚Â¢Ãƒâ€¦Ã¢â‚¬Å“ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ done (code + tests, CI green) ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â· ÃƒÆ’Ã‚Â°Ãƒâ€¦Ã‚Â¸Ãƒâ€¦Ã‚Â¸Ãƒâ€šÃ‚Â¡ partial (code exists, gap noted) ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â· ÃƒÆ’Ã‚Â¢Ãƒâ€šÃ‚Â¬Ãƒâ€¦Ã¢â‚¬Å“ not started

Keep this file current: change a row in the same commit that finishes the task.
Work so far has not followed wave order. ERP, tenancy and dispatch ran ahead of the network waves (3, 4).

## Wave summary

| Wave | Focus | Done | Open |
|---|---|---|---|
| 0 | Scaffolds | 3 of 3 | none |
| 1 | Core primitives | 5 of 6 | UI-004 partial |
| 2 | Identity, network base, DB consumers | 3 of 5 | P2P-003; TEN-021 partial |
| 3 | Network layer | 4 of 4 | none |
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
| 0 | P2P-001 scaffold | ÃƒÆ’Ã‚Â¢Ãƒâ€¦Ã¢â‚¬Å“ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ | `133f025` |
| 0 | TEN-001 scaffold | ÃƒÆ’Ã‚Â¢Ãƒâ€¦Ã¢â‚¬Å“ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ | `133f025` |
| 0 | UI-001 scaffold | ÃƒÆ’Ã‚Â¢Ãƒâ€¦Ã¢â‚¬Å“ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ | `133f025` (no tests yet) |
| 1 | P2P-002 DID + keystore | ÃƒÆ’Ã‚Â¢Ãƒâ€¦Ã¢â‚¬Å“ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ | `44fcad5` |
| 1 | P2P-030 event bus | ÃƒÆ’Ã‚Â¢Ãƒâ€¦Ã¢â‚¬Å“ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ | `692950f` |
| 1 | P2P-031 JSON-LD validator | ÃƒÆ’Ã‚Â¢Ãƒâ€¦Ã¢â‚¬Å“ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ | `9a03254` |
| 1 | TEN-002 DB schema | ÃƒÆ’Ã‚Â¢Ãƒâ€¦Ã¢â‚¬Å“ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ | migrations in `hub-tenancy` |
| 1 | TEN-003 pricing formula | ÃƒÆ’Ã‚Â¢Ãƒâ€¦Ã¢â‚¬Å“ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ | `seats.ts`, `seats.test.ts` |
| 1 | UI-004 service stubs | ÃƒÆ’Ã‚Â°Ãƒâ€¦Ã‚Â¸Ãƒâ€¦Ã‚Â¸Ãƒâ€šÃ‚Â¡ | only `stores/hub.ts`; no tests |
| 2 | P2P-003 HNS + ENS | ÃƒÆ’Ã‚Â¢Ãƒâ€šÃ‚Â¬Ãƒâ€¦Ã¢â‚¬Å“ | no resolver code |
| 2 | P2P-010 libp2p node | ÃƒÆ’Ã‚Â¢Ãƒâ€¦Ã¢â‚¬Å“ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ | `1e50b3e` |
| 2 | P2P-032 outbound queue | ÃƒÆ’Ã‚Â¢Ãƒâ€¦Ã¢â‚¬Å“ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ | `9a1cd7d` |
| 2 | TEN-010 lifecycle FSM | ÃƒÆ’Ã‚Â¢Ãƒâ€¦Ã¢â‚¬Å“ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ | `ac5acc7` |
| 2 | TEN-021 agentConfig storage | ÃƒÆ’Ã‚Â°Ãƒâ€¦Ã‚Â¸Ãƒâ€¦Ã‚Â¸Ãƒâ€šÃ‚Â¡ | `agent/agentConfig.ts` exists; no test mentions it |
| 3 | P2P-011 DHT discovery | ÃƒÆ’Ã‚Â¢Ãƒâ€šÃ‚Â¬Ãƒâ€¦Ã¢â‚¬Å“ | next in the network path |
| 3 | P2P-012 NAT traversal | ÃƒÆ’Ã‚Â¢Ãƒâ€šÃ‚Â¬Ãƒâ€¦Ã¢â‚¬Å“ | ICE servers are passed to WebRTC, no fallback chain |
| 3 | P2P-020 Helia storage | ÃƒÆ’Ã‚Â¢Ãƒâ€šÃ‚Â¬Ãƒâ€¦Ã¢â‚¬Å“ | `storage/index.ts` is empty |
| 3 | TEN-011 Hub provisioning | ÃƒÆ’Ã‚Â¢Ãƒâ€¦Ã¢â‚¬Å“ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ | `de16ba9` |
| 4 | P2P-021 block policy | ÃƒÆ’Ã‚Â¢Ãƒâ€šÃ‚Â¬Ãƒâ€¦Ã¢â‚¬Å“ | |
| 4 | P2P-022 Filecoin stub | ÃƒÆ’Ã‚Â¢Ãƒâ€šÃ‚Â¬Ãƒâ€¦Ã¢â‚¬Å“ | |
| 4 | TEN-012 seat roster | ÃƒÆ’Ã‚Â¢Ãƒâ€¦Ã¢â‚¬Å“ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ | `1688004` |
| 5 | P2P-033 dispatch pipeline | ÃƒÆ’Ã‚Â¢Ãƒâ€¦Ã¢â‚¬Å“ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ | `84947b6`; replay guard, addressee check added later |
| 5 | TEN-013 async seat unlock | ÃƒÆ’Ã‚Â¢Ãƒâ€¦Ã¢â‚¬Å“ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ | `ff894ad` |
| 5 | TEN-020 billing cycle | ÃƒÆ’Ã‚Â¢Ãƒâ€šÃ‚Â¬Ãƒâ€¦Ã¢â‚¬Å“ | no billing-cycle code |
| 6 | P2P-040 public API | ÃƒÆ’Ã‚Â¢Ãƒâ€šÃ‚Â¬Ãƒâ€¦Ã¢â‚¬Å“ | |
| 6 | ERP-001 erp-domain scaffold | ÃƒÆ’Ã‚Â¢Ãƒâ€¦Ã¢â‚¬Å“ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ | `61cf300` |
| 6 | UI-003 stores + bus subscriber | ÃƒÆ’Ã‚Â°Ãƒâ€¦Ã‚Â¸Ãƒâ€¦Ã‚Â¸Ãƒâ€šÃ‚Â¡ | `stores/hub.ts` only; no bus subscriber |
| 7 | ERP-002 B2B routing | ÃƒÆ’Ã‚Â¢Ãƒâ€¦Ã¢â‚¬Å“ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ | `a30734e` |
| 7 | ERP-010 P2I schemas | ÃƒÆ’Ã‚Â¢Ãƒâ€¦Ã¢â‚¬Å“ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ | `e5a064f` |
| 7 | ERP-020 BOM schemas | ÃƒÆ’Ã‚Â¢Ãƒâ€¦Ã¢â‚¬Å“ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ | `89444aa` |
| 7 | ERP-030 P2P schemas | ÃƒÆ’Ã‚Â¢Ãƒâ€¦Ã¢â‚¬Å“ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ | `784b73c` |
| 7 | ERP-040 O2C schemas | ÃƒÆ’Ã‚Â¢Ãƒâ€¦Ã¢â‚¬Å“ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ | `c261e3b` |
| 7 | ERP-050 supply chain schemas | ÃƒÆ’Ã‚Â¢Ãƒâ€¦Ã¢â‚¬Å“ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ | `b889041` |
| 7 | BYO-001 scaffold | ÃƒÆ’Ã‚Â¢Ãƒâ€¦Ã¢â‚¬Å“ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ | `packages/byo-agent` |
| 7 | UI-010 VerticalGate | ÃƒÆ’Ã‚Â°Ãƒâ€¦Ã‚Â¸Ãƒâ€¦Ã‚Â¸Ãƒâ€šÃ‚Â¡ | component exists; Playwright gating test missing |
| 8 | ERP-011 P2I logic | ÃƒÆ’Ã‚Â¢Ãƒâ€¦Ã¢â‚¬Å“ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ | `dbeb66e`, `44eeed2` |
| 8 | ERP-021 BOM cost roll-up | ÃƒÆ’Ã‚Â¢Ãƒâ€¦Ã¢â‚¬Å“ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ | `3369bd2` |
| 8 | ERP-031 P2P workflow | ÃƒÆ’Ã‚Â¢Ãƒâ€¦Ã¢â‚¬Å“ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ | `db3ff0c` |
| 8 | ERP-041 O2C workflow | ÃƒÆ’Ã‚Â¢Ãƒâ€¦Ã¢â‚¬Å“ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ | `98179bb` |
| 8 | ERP-051 supply chain logic | ÃƒÆ’Ã‚Â¢Ãƒâ€¦Ã¢â‚¬Å“ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ | `353df59`, `dc2e031` |
| 8 | BYO-002 tool manifest + filter | ÃƒÆ’Ã‚Â¢Ãƒâ€¦Ã¢â‚¬Å“ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ | `manifest.ts`, `manifest.test.ts` |
| 8 | BYO-010 endpoint validation | ÃƒÆ’Ã‚Â¢Ãƒâ€šÃ‚Â¬Ãƒâ€¦Ã¢â‚¬Å“ | |
| 8 | BYO-020 assembleAgentContext | ÃƒÆ’Ã‚Â¢Ãƒâ€¦Ã¢â‚¬Å“ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ | `assemble.ts`, `contextAudit.test.ts` |
| 8 | BYO-030 typed errors | ÃƒÆ’Ã‚Â¢Ãƒâ€šÃ‚Â¬Ãƒâ€¦Ã¢â‚¬Å“ | |
| 8 | UI-002 PWA shell | ÃƒÆ’Ã‚Â¢Ãƒâ€šÃ‚Â¬Ãƒâ€¦Ã¢â‚¬Å“ | |
| 8 | UI-011 hub shell layout | ÃƒÆ’Ã‚Â¢Ãƒâ€šÃ‚Â¬Ãƒâ€¦Ã¢â‚¬Å“ | |
| 9 | ERP-060 projection audit | ÃƒÆ’Ã‚Â¢Ãƒâ€¦Ã¢â‚¬Å“ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ | `a484f8c`; consumer order, invoice, shipment views |
| 9 | ERP-061 cross-hub roundtrip | ÃƒÆ’Ã‚Â°Ãƒâ€¦Ã‚Â¸Ãƒâ€¦Ã‚Â¸Ãƒâ€šÃ‚Â¡ | PO round trip in `crossHubPo.test.ts`; O2C and custody round trips not in this suite |
| 9 | BYO-011 registration lifecycle | ÃƒÆ’Ã‚Â¢Ãƒâ€šÃ‚Â¬Ãƒâ€¦Ã¢â‚¬Å“ | |
| 9 | BYO-031 dispatcher | ÃƒÆ’Ã‚Â¢Ãƒâ€šÃ‚Â¬Ãƒâ€¦Ã¢â‚¬Å“ | |
| 9 | UI-012 sync badge + conflict | ÃƒÆ’Ã‚Â°Ãƒâ€¦Ã‚Â¸Ãƒâ€¦Ã‚Â¸Ãƒâ€šÃ‚Â¡ | `SyncBadge.svelte` only; no conflict panel |
| 9 | UI-013 onboarding wizard | ÃƒÆ’Ã‚Â¢Ãƒâ€šÃ‚Â¬Ãƒâ€¦Ã¢â‚¬Å“ | |
| 9 | UI-020 P2I views | ÃƒÆ’Ã‚Â¢Ãƒâ€šÃ‚Â¬Ãƒâ€¦Ã¢â‚¬Å“ | |
| 9 | UI-021 BOM tree | ÃƒÆ’Ã‚Â¢Ãƒâ€šÃ‚Â¬Ãƒâ€¦Ã¢â‚¬Å“ | |
| 9 | UI-022 P2P views | ÃƒÆ’Ã‚Â¢Ãƒâ€šÃ‚Â¬Ãƒâ€¦Ã¢â‚¬Å“ | |
| 9 | UI-023 O2C views | ÃƒÆ’Ã‚Â¢Ãƒâ€šÃ‚Â¬Ãƒâ€¦Ã¢â‚¬Å“ | |
| 9 | UI-024 supply chain timeline | ÃƒÆ’Ã‚Â¢Ãƒâ€šÃ‚Â¬Ãƒâ€¦Ã¢â‚¬Å“ | |
| 9 | UI-030 consumer shell | ÃƒÆ’Ã‚Â¢Ãƒâ€šÃ‚Â¬Ãƒâ€¦Ã¢â‚¬Å“ | |
| 10 | BYO-032 full gateway | ÃƒÆ’Ã‚Â¢Ãƒâ€šÃ‚Â¬Ãƒâ€¦Ã¢â‚¬Å“ | |
| 10 | BYO-040 HTTPS client | ÃƒÆ’Ã‚Â¢Ãƒâ€šÃ‚Â¬Ãƒâ€¦Ã¢â‚¬Å“ | |
| 10 | UI-031 EatOut app | ÃƒÆ’Ã‚Â¢Ãƒâ€šÃ‚Â¬Ãƒâ€¦Ã¢â‚¬Å“ | |
| 10 | UI-032 catalogue | ÃƒÆ’Ã‚Â¢Ãƒâ€šÃ‚Â¬Ãƒâ€¦Ã¢â‚¬Å“ | |
| 10 | UI-040 agent chat panel | ÃƒÆ’Ã‚Â¢Ãƒâ€šÃ‚Â¬Ãƒâ€¦Ã¢â‚¬Å“ | |
| 10 | P2P-041 P2P hardening | ÃƒÆ’Ã‚Â¢Ãƒâ€šÃ‚Â¬Ãƒâ€¦Ã¢â‚¬Å“ | |
| 10 | TEN-030 tenancy hardening | ÃƒÆ’Ã‚Â¢Ãƒâ€šÃ‚Â¬Ãƒâ€¦Ã¢â‚¬Å“ | |
| 11 | BYO-050 activity log | ÃƒÆ’Ã‚Â¢Ãƒâ€šÃ‚Â¬Ãƒâ€¦Ã¢â‚¬Å“ | |
| 11 | UI-050 accessibility audit | ÃƒÆ’Ã‚Â¢Ãƒâ€šÃ‚Â¬Ãƒâ€¦Ã¢â‚¬Å“ | |
| 11 | UI-051 type safety check | ÃƒÆ’Ã‚Â¢Ãƒâ€šÃ‚Â¬Ãƒâ€¦Ã¢â‚¬Å“ | |
| 11 | UI-052 consumer privacy suite | ÃƒÆ’Ã‚Â¢Ãƒâ€šÃ‚Â¬Ãƒâ€¦Ã¢â‚¬Å“ | |
| 12 | BYO-060 BYO-Agent hardening | ÃƒÆ’Ã‚Â¢Ãƒâ€šÃ‚Â¬Ãƒâ€¦Ã¢â‚¬Å“ | |
| 12 | BYO-061 vertical gating suite | ÃƒÆ’Ã‚Â¢Ãƒâ€šÃ‚Â¬Ãƒâ€¦Ã¢â‚¬Å“ | |

## Work outside the wave list

CI (typecheck, migration drift, coverage, gitleaks, audit) ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â· `@sapps/hub-node` `startHub` ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â· keystore-backed custody signing ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â· SQLite replay guard ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â· addressee check ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â· hub-tenancy migrations ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â· zod 4 / vitest 4 / vite 8 upgrade.

## Critical path

P2P-001 ÃƒÆ’Ã‚Â¢Ãƒâ€¦Ã¢â‚¬Å“ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ P2P-002 ÃƒÆ’Ã‚Â¢Ãƒâ€¦Ã¢â‚¬Å“ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ P2P-010 ÃƒÆ’Ã‚Â¢Ãƒâ€¦Ã¢â‚¬Å“ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ P2P-011/012 ÃƒÆ’Ã‚Â¢Ãƒâ€šÃ‚Â¬Ãƒâ€¦Ã¢â‚¬Å“ ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ P2P-033 ÃƒÆ’Ã‚Â¢Ãƒâ€¦Ã¢â‚¬Å“ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ ERP-001 ÃƒÆ’Ã‚Â¢Ãƒâ€¦Ã¢â‚¬Å“ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ ERP-002 ÃƒÆ’Ã‚Â¢Ãƒâ€¦Ã¢â‚¬Å“ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ ERP-031/051 ÃƒÆ’Ã‚Â¢Ãƒâ€¦Ã¢â‚¬Å“ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ BYO-032 ÃƒÆ’Ã‚Â¢Ãƒâ€šÃ‚Â¬Ãƒâ€¦Ã¢â‚¬Å“ ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ BYO-060 ÃƒÆ’Ã‚Â¢Ãƒâ€šÃ‚Â¬Ãƒâ€¦Ã¢â‚¬Å“

The open step on the path is BYO-032 (the BYO-Agent gateway). After that it is the BYO-Agent gateway.
