# Build status by wave

Plan: tasks in one wave can run in parallel; a wave starts after the one before it.
Specs: `.kiro/specs/<package>/tasks.md` (workspace `workspace-member-ideate`).

Legend: Ã¢Å“â€¦ done (code + tests, CI green) Ã‚Â· Ã°Å¸Å¸Â¡ partial (code exists, gap noted) Ã‚Â· Ã¢Â¬Å“ not started

Keep this file current: change a row in the same commit that finishes the task.
Work so far has not followed wave order. ERP, tenancy and dispatch ran ahead of the network waves (3, 4).

## Wave summary

| Wave | Focus | Done | Open |
|---|---|---|---|
| 0 | Scaffolds | 3 of 3 | none |
| 1 | Core primitives | 5 of 6 | UI-004 partial |
| 2 | Identity, network base, DB consumers | 3 of 5 | P2P-003; TEN-021 partial |
| 3 | Network layer | 2 of 4 | P2P-012, P2P-020 |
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
| 0 | P2P-001 scaffold | Ã¢Å“â€¦ | `133f025` |
| 0 | TEN-001 scaffold | Ã¢Å“â€¦ | `133f025` |
| 0 | UI-001 scaffold | Ã¢Å“â€¦ | `133f025` (no tests yet) |
| 1 | P2P-002 DID + keystore | Ã¢Å“â€¦ | `44fcad5` |
| 1 | P2P-030 event bus | Ã¢Å“â€¦ | `692950f` |
| 1 | P2P-031 JSON-LD validator | Ã¢Å“â€¦ | `9a03254` |
| 1 | TEN-002 DB schema | Ã¢Å“â€¦ | migrations in `hub-tenancy` |
| 1 | TEN-003 pricing formula | Ã¢Å“â€¦ | `seats.ts`, `seats.test.ts` |
| 1 | UI-004 service stubs | Ã°Å¸Å¸Â¡ | only `stores/hub.ts`; no tests |
| 2 | P2P-003 HNS + ENS | Ã¢Â¬Å“ | no resolver code |
| 2 | P2P-010 libp2p node | Ã¢Å“â€¦ | `1e50b3e` |
| 2 | P2P-032 outbound queue | Ã¢Å“â€¦ | `9a1cd7d` |
| 2 | TEN-010 lifecycle FSM | Ã¢Å“â€¦ | `ac5acc7` |
| 2 | TEN-021 agentConfig storage | Ã°Å¸Å¸Â¡ | `agent/agentConfig.ts` exists; no test mentions it |
| 3 | P2P-011 DHT discovery | Ã¢Â¬Å“ | next in the network path |
| 3 | P2P-012 NAT traversal | Ã¢Â¬Å“ | ICE servers are passed to WebRTC, no fallback chain |
| 3 | P2P-020 Helia storage | Ã¢Â¬Å“ | `storage/index.ts` is empty |
| 3 | TEN-011 Hub provisioning | Ã¢Å“â€¦ | `de16ba9` |
| 4 | P2P-021 block policy | Ã¢Â¬Å“ | |
| 4 | P2P-022 Filecoin stub | Ã¢Â¬Å“ | |
| 4 | TEN-012 seat roster | Ã¢Å“â€¦ | `1688004` |
| 5 | P2P-033 dispatch pipeline | Ã¢Å“â€¦ | `84947b6`; replay guard, addressee check added later |
| 5 | TEN-013 async seat unlock | Ã¢Å“â€¦ | `ff894ad` |
| 5 | TEN-020 billing cycle | Ã¢Â¬Å“ | no billing-cycle code |
| 6 | P2P-040 public API | Ã¢Â¬Å“ | |
| 6 | ERP-001 erp-domain scaffold | Ã¢Å“â€¦ | `61cf300` |
| 6 | UI-003 stores + bus subscriber | Ã°Å¸Å¸Â¡ | `stores/hub.ts` only; no bus subscriber |
| 7 | ERP-002 B2B routing | Ã¢Å“â€¦ | `a30734e` |
| 7 | ERP-010 P2I schemas | Ã¢Å“â€¦ | `e5a064f` |
| 7 | ERP-020 BOM schemas | Ã¢Å“â€¦ | `89444aa` |
| 7 | ERP-030 P2P schemas | Ã¢Å“â€¦ | `784b73c` |
| 7 | ERP-040 O2C schemas | Ã¢Å“â€¦ | `c261e3b` |
| 7 | ERP-050 supply chain schemas | Ã¢Å“â€¦ | `b889041` |
| 7 | BYO-001 scaffold | Ã¢Å“â€¦ | `packages/byo-agent` |
| 7 | UI-010 VerticalGate | Ã°Å¸Å¸Â¡ | component exists; Playwright gating test missing |
| 8 | ERP-011 P2I logic | Ã¢Å“â€¦ | `dbeb66e`, `44eeed2` |
| 8 | ERP-021 BOM cost roll-up | Ã¢Å“â€¦ | `3369bd2` |
| 8 | ERP-031 P2P workflow | Ã¢Å“â€¦ | `db3ff0c` |
| 8 | ERP-041 O2C workflow | Ã¢Å“â€¦ | `98179bb` |
| 8 | ERP-051 supply chain logic | Ã¢Å“â€¦ | `353df59`, `dc2e031` |
| 8 | BYO-002 tool manifest + filter | Ã¢Å“â€¦ | `manifest.ts`, `manifest.test.ts` |
| 8 | BYO-010 endpoint validation | Ã¢Â¬Å“ | |
| 8 | BYO-020 assembleAgentContext | Ã¢Å“â€¦ | `assemble.ts`, `contextAudit.test.ts` |
| 8 | BYO-030 typed errors | Ã¢Â¬Å“ | |
| 8 | UI-002 PWA shell | Ã¢Â¬Å“ | |
| 8 | UI-011 hub shell layout | Ã¢Â¬Å“ | |
| 9 | ERP-060 projection audit | Ã¢Å“â€¦ | `a484f8c`; consumer order, invoice, shipment views |
| 9 | ERP-061 cross-hub roundtrip | Ã°Å¸Å¸Â¡ | PO round trip in `crossHubPo.test.ts`; O2C and custody round trips not in this suite |
| 9 | BYO-011 registration lifecycle | Ã¢Â¬Å“ | |
| 9 | BYO-031 dispatcher | Ã¢Â¬Å“ | |
| 9 | UI-012 sync badge + conflict | Ã°Å¸Å¸Â¡ | `SyncBadge.svelte` only; no conflict panel |
| 9 | UI-013 onboarding wizard | Ã¢Â¬Å“ | |
| 9 | UI-020 P2I views | Ã¢Â¬Å“ | |
| 9 | UI-021 BOM tree | Ã¢Â¬Å“ | |
| 9 | UI-022 P2P views | Ã¢Â¬Å“ | |
| 9 | UI-023 O2C views | Ã¢Â¬Å“ | |
| 9 | UI-024 supply chain timeline | Ã¢Â¬Å“ | |
| 9 | UI-030 consumer shell | Ã¢Â¬Å“ | |
| 10 | BYO-032 full gateway | Ã¢Â¬Å“ | |
| 10 | BYO-040 HTTPS client | Ã¢Â¬Å“ | |
| 10 | UI-031 EatOut app | Ã¢Â¬Å“ | |
| 10 | UI-032 catalogue | Ã¢Â¬Å“ | |
| 10 | UI-040 agent chat panel | Ã¢Â¬Å“ | |
| 10 | P2P-041 P2P hardening | Ã¢Â¬Å“ | |
| 10 | TEN-030 tenancy hardening | Ã¢Â¬Å“ | |
| 11 | BYO-050 activity log | Ã¢Â¬Å“ | |
| 11 | UI-050 accessibility audit | Ã¢Â¬Å“ | |
| 11 | UI-051 type safety check | Ã¢Â¬Å“ | |
| 11 | UI-052 consumer privacy suite | Ã¢Â¬Å“ | |
| 12 | BYO-060 BYO-Agent hardening | Ã¢Â¬Å“ | |
| 12 | BYO-061 vertical gating suite | Ã¢Â¬Å“ | |

## Work outside the wave list

CI (typecheck, migration drift, coverage, gitleaks, audit) Ã‚Â· `@sapps/hub-node` `startHub` Ã‚Â· keystore-backed custody signing Ã‚Â· SQLite replay guard Ã‚Â· addressee check Ã‚Â· hub-tenancy migrations Ã‚Â· zod 4 / vitest 4 / vite 8 upgrade.

## Critical path

P2P-001 Ã¢Å“â€¦ Ã¢â€ â€™ P2P-002 Ã¢Å“â€¦ Ã¢â€ â€™ P2P-010 Ã¢Å“â€¦ Ã¢â€ â€™ P2P-011/012 Ã¢Â¬Å“ Ã¢â€ â€™ P2P-033 Ã¢Å“â€¦ Ã¢â€ â€™ ERP-001 Ã¢Å“â€¦ Ã¢â€ â€™ ERP-002 Ã¢Å“â€¦ Ã¢â€ â€™ ERP-031/051 Ã¢Å“â€¦ Ã¢â€ â€™ BYO-032 Ã¢Â¬Å“ Ã¢â€ â€™ BYO-060 Ã¢Â¬Å“

The open step on the path is P2P-012. After that it is the BYO-Agent gateway.
