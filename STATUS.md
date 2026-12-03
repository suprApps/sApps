# Build status by wave

Plan: tasks in one wave can run in parallel; a wave starts after the one before it.
Specs: `.kiro/specs/<package>/tasks.md` (workspace `workspace-member-ideate`).

Legend: ÃƒÂ¢Ã…â€œÃ¢â‚¬Â¦ done (code + tests, CI green) Ãƒâ€šÃ‚Â· ÃƒÂ°Ã…Â¸Ã…Â¸Ã‚Â¡ partial (code exists, gap noted) Ãƒâ€šÃ‚Â· ÃƒÂ¢Ã‚Â¬Ã…â€œ not started

Keep this file current: change a row in the same commit that finishes the task.
Work so far has not followed wave order. ERP, tenancy and dispatch ran ahead of the network waves (3, 4).

## Wave summary

| Wave | Focus | Done | Open |
|---|---|---|---|
| 0 | Scaffolds | 3 of 3 | none |
| 1 | Core primitives | 5 of 6 | UI-004 partial |
| 2 | Identity, network base, DB consumers | 3 of 5 | P2P-003; TEN-021 partial |
| 3 | Network layer | 3 of 4 | P2P-020 |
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
| 0 | P2P-001 scaffold | ÃƒÂ¢Ã…â€œÃ¢â‚¬Â¦ | `133f025` |
| 0 | TEN-001 scaffold | ÃƒÂ¢Ã…â€œÃ¢â‚¬Â¦ | `133f025` |
| 0 | UI-001 scaffold | ÃƒÂ¢Ã…â€œÃ¢â‚¬Â¦ | `133f025` (no tests yet) |
| 1 | P2P-002 DID + keystore | ÃƒÂ¢Ã…â€œÃ¢â‚¬Â¦ | `44fcad5` |
| 1 | P2P-030 event bus | ÃƒÂ¢Ã…â€œÃ¢â‚¬Â¦ | `692950f` |
| 1 | P2P-031 JSON-LD validator | ÃƒÂ¢Ã…â€œÃ¢â‚¬Â¦ | `9a03254` |
| 1 | TEN-002 DB schema | ÃƒÂ¢Ã…â€œÃ¢â‚¬Â¦ | migrations in `hub-tenancy` |
| 1 | TEN-003 pricing formula | ÃƒÂ¢Ã…â€œÃ¢â‚¬Â¦ | `seats.ts`, `seats.test.ts` |
| 1 | UI-004 service stubs | ÃƒÂ°Ã…Â¸Ã…Â¸Ã‚Â¡ | only `stores/hub.ts`; no tests |
| 2 | P2P-003 HNS + ENS | ÃƒÂ¢Ã‚Â¬Ã…â€œ | no resolver code |
| 2 | P2P-010 libp2p node | ÃƒÂ¢Ã…â€œÃ¢â‚¬Â¦ | `1e50b3e` |
| 2 | P2P-032 outbound queue | ÃƒÂ¢Ã…â€œÃ¢â‚¬Â¦ | `9a1cd7d` |
| 2 | TEN-010 lifecycle FSM | ÃƒÂ¢Ã…â€œÃ¢â‚¬Â¦ | `ac5acc7` |
| 2 | TEN-021 agentConfig storage | ÃƒÂ°Ã…Â¸Ã…Â¸Ã‚Â¡ | `agent/agentConfig.ts` exists; no test mentions it |
| 3 | P2P-011 DHT discovery | ÃƒÂ¢Ã‚Â¬Ã…â€œ | next in the network path |
| 3 | P2P-012 NAT traversal | ÃƒÂ¢Ã‚Â¬Ã…â€œ | ICE servers are passed to WebRTC, no fallback chain |
| 3 | P2P-020 Helia storage | ÃƒÂ¢Ã‚Â¬Ã…â€œ | `storage/index.ts` is empty |
| 3 | TEN-011 Hub provisioning | ÃƒÂ¢Ã…â€œÃ¢â‚¬Â¦ | `de16ba9` |
| 4 | P2P-021 block policy | ÃƒÂ¢Ã‚Â¬Ã…â€œ | |
| 4 | P2P-022 Filecoin stub | ÃƒÂ¢Ã‚Â¬Ã…â€œ | |
| 4 | TEN-012 seat roster | ÃƒÂ¢Ã…â€œÃ¢â‚¬Â¦ | `1688004` |
| 5 | P2P-033 dispatch pipeline | ÃƒÂ¢Ã…â€œÃ¢â‚¬Â¦ | `84947b6`; replay guard, addressee check added later |
| 5 | TEN-013 async seat unlock | ÃƒÂ¢Ã…â€œÃ¢â‚¬Â¦ | `ff894ad` |
| 5 | TEN-020 billing cycle | ÃƒÂ¢Ã‚Â¬Ã…â€œ | no billing-cycle code |
| 6 | P2P-040 public API | ÃƒÂ¢Ã‚Â¬Ã…â€œ | |
| 6 | ERP-001 erp-domain scaffold | ÃƒÂ¢Ã…â€œÃ¢â‚¬Â¦ | `61cf300` |
| 6 | UI-003 stores + bus subscriber | ÃƒÂ°Ã…Â¸Ã…Â¸Ã‚Â¡ | `stores/hub.ts` only; no bus subscriber |
| 7 | ERP-002 B2B routing | ÃƒÂ¢Ã…â€œÃ¢â‚¬Â¦ | `a30734e` |
| 7 | ERP-010 P2I schemas | ÃƒÂ¢Ã…â€œÃ¢â‚¬Â¦ | `e5a064f` |
| 7 | ERP-020 BOM schemas | ÃƒÂ¢Ã…â€œÃ¢â‚¬Â¦ | `89444aa` |
| 7 | ERP-030 P2P schemas | ÃƒÂ¢Ã…â€œÃ¢â‚¬Â¦ | `784b73c` |
| 7 | ERP-040 O2C schemas | ÃƒÂ¢Ã…â€œÃ¢â‚¬Â¦ | `c261e3b` |
| 7 | ERP-050 supply chain schemas | ÃƒÂ¢Ã…â€œÃ¢â‚¬Â¦ | `b889041` |
| 7 | BYO-001 scaffold | ÃƒÂ¢Ã…â€œÃ¢â‚¬Â¦ | `packages/byo-agent` |
| 7 | UI-010 VerticalGate | ÃƒÂ°Ã…Â¸Ã…Â¸Ã‚Â¡ | component exists; Playwright gating test missing |
| 8 | ERP-011 P2I logic | ÃƒÂ¢Ã…â€œÃ¢â‚¬Â¦ | `dbeb66e`, `44eeed2` |
| 8 | ERP-021 BOM cost roll-up | ÃƒÂ¢Ã…â€œÃ¢â‚¬Â¦ | `3369bd2` |
| 8 | ERP-031 P2P workflow | ÃƒÂ¢Ã…â€œÃ¢â‚¬Â¦ | `db3ff0c` |
| 8 | ERP-041 O2C workflow | ÃƒÂ¢Ã…â€œÃ¢â‚¬Â¦ | `98179bb` |
| 8 | ERP-051 supply chain logic | ÃƒÂ¢Ã…â€œÃ¢â‚¬Â¦ | `353df59`, `dc2e031` |
| 8 | BYO-002 tool manifest + filter | ÃƒÂ¢Ã…â€œÃ¢â‚¬Â¦ | `manifest.ts`, `manifest.test.ts` |
| 8 | BYO-010 endpoint validation | ÃƒÂ¢Ã‚Â¬Ã…â€œ | |
| 8 | BYO-020 assembleAgentContext | ÃƒÂ¢Ã…â€œÃ¢â‚¬Â¦ | `assemble.ts`, `contextAudit.test.ts` |
| 8 | BYO-030 typed errors | ÃƒÂ¢Ã‚Â¬Ã…â€œ | |
| 8 | UI-002 PWA shell | ÃƒÂ¢Ã‚Â¬Ã…â€œ | |
| 8 | UI-011 hub shell layout | ÃƒÂ¢Ã‚Â¬Ã…â€œ | |
| 9 | ERP-060 projection audit | ÃƒÂ¢Ã…â€œÃ¢â‚¬Â¦ | `a484f8c`; consumer order, invoice, shipment views |
| 9 | ERP-061 cross-hub roundtrip | ÃƒÂ°Ã…Â¸Ã…Â¸Ã‚Â¡ | PO round trip in `crossHubPo.test.ts`; O2C and custody round trips not in this suite |
| 9 | BYO-011 registration lifecycle | ÃƒÂ¢Ã‚Â¬Ã…â€œ | |
| 9 | BYO-031 dispatcher | ÃƒÂ¢Ã‚Â¬Ã…â€œ | |
| 9 | UI-012 sync badge + conflict | ÃƒÂ°Ã…Â¸Ã…Â¸Ã‚Â¡ | `SyncBadge.svelte` only; no conflict panel |
| 9 | UI-013 onboarding wizard | ÃƒÂ¢Ã‚Â¬Ã…â€œ | |
| 9 | UI-020 P2I views | ÃƒÂ¢Ã‚Â¬Ã…â€œ | |
| 9 | UI-021 BOM tree | ÃƒÂ¢Ã‚Â¬Ã…â€œ | |
| 9 | UI-022 P2P views | ÃƒÂ¢Ã‚Â¬Ã…â€œ | |
| 9 | UI-023 O2C views | ÃƒÂ¢Ã‚Â¬Ã…â€œ | |
| 9 | UI-024 supply chain timeline | ÃƒÂ¢Ã‚Â¬Ã…â€œ | |
| 9 | UI-030 consumer shell | ÃƒÂ¢Ã‚Â¬Ã…â€œ | |
| 10 | BYO-032 full gateway | ÃƒÂ¢Ã‚Â¬Ã…â€œ | |
| 10 | BYO-040 HTTPS client | ÃƒÂ¢Ã‚Â¬Ã…â€œ | |
| 10 | UI-031 EatOut app | ÃƒÂ¢Ã‚Â¬Ã…â€œ | |
| 10 | UI-032 catalogue | ÃƒÂ¢Ã‚Â¬Ã…â€œ | |
| 10 | UI-040 agent chat panel | ÃƒÂ¢Ã‚Â¬Ã…â€œ | |
| 10 | P2P-041 P2P hardening | ÃƒÂ¢Ã‚Â¬Ã…â€œ | |
| 10 | TEN-030 tenancy hardening | ÃƒÂ¢Ã‚Â¬Ã…â€œ | |
| 11 | BYO-050 activity log | ÃƒÂ¢Ã‚Â¬Ã…â€œ | |
| 11 | UI-050 accessibility audit | ÃƒÂ¢Ã‚Â¬Ã…â€œ | |
| 11 | UI-051 type safety check | ÃƒÂ¢Ã‚Â¬Ã…â€œ | |
| 11 | UI-052 consumer privacy suite | ÃƒÂ¢Ã‚Â¬Ã…â€œ | |
| 12 | BYO-060 BYO-Agent hardening | ÃƒÂ¢Ã‚Â¬Ã…â€œ | |
| 12 | BYO-061 vertical gating suite | ÃƒÂ¢Ã‚Â¬Ã…â€œ | |

## Work outside the wave list

CI (typecheck, migration drift, coverage, gitleaks, audit) Ãƒâ€šÃ‚Â· `@sapps/hub-node` `startHub` Ãƒâ€šÃ‚Â· keystore-backed custody signing Ãƒâ€šÃ‚Â· SQLite replay guard Ãƒâ€šÃ‚Â· addressee check Ãƒâ€šÃ‚Â· hub-tenancy migrations Ãƒâ€šÃ‚Â· zod 4 / vitest 4 / vite 8 upgrade.

## Critical path

P2P-001 ÃƒÂ¢Ã…â€œÃ¢â‚¬Â¦ ÃƒÂ¢Ã¢â‚¬Â Ã¢â‚¬â„¢ P2P-002 ÃƒÂ¢Ã…â€œÃ¢â‚¬Â¦ ÃƒÂ¢Ã¢â‚¬Â Ã¢â‚¬â„¢ P2P-010 ÃƒÂ¢Ã…â€œÃ¢â‚¬Â¦ ÃƒÂ¢Ã¢â‚¬Â Ã¢â‚¬â„¢ P2P-011/012 ÃƒÂ¢Ã‚Â¬Ã…â€œ ÃƒÂ¢Ã¢â‚¬Â Ã¢â‚¬â„¢ P2P-033 ÃƒÂ¢Ã…â€œÃ¢â‚¬Â¦ ÃƒÂ¢Ã¢â‚¬Â Ã¢â‚¬â„¢ ERP-001 ÃƒÂ¢Ã…â€œÃ¢â‚¬Â¦ ÃƒÂ¢Ã¢â‚¬Â Ã¢â‚¬â„¢ ERP-002 ÃƒÂ¢Ã…â€œÃ¢â‚¬Â¦ ÃƒÂ¢Ã¢â‚¬Â Ã¢â‚¬â„¢ ERP-031/051 ÃƒÂ¢Ã…â€œÃ¢â‚¬Â¦ ÃƒÂ¢Ã¢â‚¬Â Ã¢â‚¬â„¢ BYO-032 ÃƒÂ¢Ã‚Â¬Ã…â€œ ÃƒÂ¢Ã¢â‚¬Â Ã¢â‚¬â„¢ BYO-060 ÃƒÂ¢Ã‚Â¬Ã…â€œ

The open step on the path is BYO-032 (the BYO-Agent gateway). After that it is the BYO-Agent gateway.
