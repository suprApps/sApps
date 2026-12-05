# Build status by wave

Plan: tasks in one wave can run in parallel; a wave starts after the one before it.
Specs: `.kiro/specs/<package>/tasks.md` (workspace `workspace-member-ideate`).

Legend: ✅ done (code + tests, CI green) · 🟡 partial (code exists, gap noted) · ⬜ not started

Keep this file current: change a row in the same commit that finishes the task.
Edit it with an editor tool, not a PowerShell read/replace/write: that mangles the symbols.
Work so far has not followed wave order. ERP, tenancy and dispatch ran ahead of the network waves.

## Wave summary

| Wave | Focus | Done | Open |
|---|---|---|---|
| 0 | Scaffolds | 3 of 3 | none |
| 1 | Core primitives | 5 of 6 | UI-004 partial |
| 2 | Identity, network base, DB consumers | 5 of 5 | none |
| 3 | Network layer | 4 of 4 | none |
| 4 | Storage policy + seats | 2 of 3 | P2P-021 partial |
| 5 | Dispatch + async seats | 3 of 3 | none |
| 6 | Public API, ERP scaffold, UI stores | 2 of 3 | UI-003 partial |
| 7 | ERP schemas, BYO scaffold, VerticalGate | 7 of 8 | UI-010 partial |
| 8 | ERP logic, BYO registry, UI shell | 11 of 11 | none |
| 9 | ERP hardening, BYO dispatch, UI views | 5 of 12 | see table |
| 10 | Gateway, consumer UI, hardening | 5 of 7 | UI-031, UI-032 |
| 11 | Activity log, UI hardening | 1 of 4 | UI-050, UI-051, UI-052 |
| 12 | Final hardening | 2 of 2 | none |

## Tasks

| Wave | Task | Status | Evidence / gap |
|---|---|---|---|
| 0 | P2P-001 scaffold | ✅ | `133f025` |
| 0 | TEN-001 scaffold | ✅ | `133f025` |
| 0 | UI-001 scaffold | ✅ | `133f025` (no tests yet) |
| 1 | P2P-002 DID + keystore | ✅ | `44fcad5` |
| 1 | P2P-030 event bus | ✅ | `692950f` |
| 1 | P2P-031 JSON-LD validator | ✅ | `9a03254` |
| 1 | TEN-002 DB schema | ✅ | migrations in `hub-tenancy` |
| 1 | TEN-003 pricing formula | ✅ | `seats.ts`, `seats.test.ts` |
| 1 | UI-004 service stubs | 🟡 | only `stores/hub.ts`; no tests |
| 2 | P2P-003 HNS + ENS | ✅ | `identity/hns.ts`: `bindName` gives the records to publish (TXT `sapps-did=<did>`, ENS text `sapps.did`); `resolveName` asks HNS through DNS-over-HTTPS (RFC 8484 wire format, own encoder and parser) and falls back to ENS through JSON-RPC (registry `resolver`, then `text`; EIP-137 namehash). 5 s and 64 KiB per lookup, https only, no redirects, only a valid did:key returned, never throws. In the browser entry too. `tests/hns.test.ts` (19, mocked HTTP). Limits: answers are not DNSSEC- or proof-checked (a name is a hint; DID signatures still decide), ASCII names only, no ENS wildcard or off-chain resolvers. Default endpoints (`query.hdns.io`, a public Ethereum RPC) are settings and were not checked live |
| 2 | P2P-010 libp2p node | ✅ | `1e50b3e` |
| 2 | P2P-032 outbound queue | ✅ | `9a1cd7d` |
| 2 | TEN-010 lifecycle FSM | ✅ | `ac5acc7` |
| 2 | TEN-021 agentConfig storage | ✅ | `agent_config` and `agent_secrets` tables (migration 0003), encrypted secret store `agent/secrets.ts`, tested |
| 3 | P2P-011 DHT discovery | ✅ | `fc37d58`: signed records on a private DHT, peer cache, island mode |
| 3 | P2P-012 NAT traversal | ✅ | `fc21a0d`: direct/STUN, TURN, Seednode relay with config time limits. The TURN step cannot force relay-only (libp2p limit); no real TURN server tested |
| 3 | P2P-020 Helia storage | ✅ | blockstore-fs on Node, tested. Browser (IndexedDB) path written, not tested. Storage only: Helia 7 cannot attach to our libp2p node |
| 3 | TEN-011 Hub provisioning | ✅ | `de16ba9` |
| 4 | P2P-021 block policy | 🟡 | Policy and `serveBlock` done and tested. Not wired to a network handler: no block-serving path exists yet (Helia 7 cannot attach to our libp2p node) |
| 4 | P2P-022 Filecoin stub | ✅ | `createFilecoinPinService`: PinPending for PUBLIC blocks only; no real deals |
| 4 | TEN-012 seat roster | ✅ | `1688004` |
| 5 | P2P-033 dispatch pipeline | ✅ | `84947b6`; replay guard, addressee check added later |
| 5 | TEN-013 async seat unlock | ✅ | `ff894ad` |
| 5 | TEN-020 billing cycle | ✅ | `billing/cycle.ts` `closeCycle`: month close, once per month, charge via stubbed processor with idempotency key, retry after failure. Seats release by month (no `seatReleasedAt` column). Runs on its own via `startBillingScheduler` (`HubConfig.billing`): hourly, catches up missed months, retries failed charges |
| 6 | P2P-040 public API | ✅ | `core.ts` `createP2PCore({ signer, db, network \| transport, storage? })` returns `{ did, bus, node, helia, dispatch, start, stop }`; `startHub` now builds its P2P layer with it. Browser entry `@sapps/p2p-core/browser` (DID, bus, message validation, memory replay guard, config); `tests/browserBundle.test.ts` bundles it for the browser with esbuild and fails on better-sqlite3, Node built-ins, fs stores or TCP. The node, queue and Helia are Node-only until a browser storage backend exists. Named exports kept for single parts; only `.` and `./browser` paths are exported |
| 6 | ERP-001 erp-domain scaffold | ✅ | `61cf300` |
| 6 | UI-003 stores + bus subscriber | 🟡 | `stores/hub.ts` only; no bus subscriber |
| 7 | ERP-002 B2B routing | ✅ | `a30734e` |
| 7 | ERP-010 P2I schemas | ✅ | `e5a064f` |
| 7 | ERP-020 BOM schemas | ✅ | `89444aa` |
| 7 | ERP-030 P2P schemas | ✅ | `784b73c` |
| 7 | ERP-040 O2C schemas | ✅ | `c261e3b` |
| 7 | ERP-050 supply chain schemas | ✅ | `b889041` |
| 7 | BYO-001 scaffold | ✅ | `packages/byo-agent` |
| 7 | UI-010 VerticalGate | 🟡 | component exists; nav gating (`lib/nav.ts`) has a Playwright test (BOM item for Manufacturer, not Reseller). `VerticalGate` rewritten in Svelte 5 (`module` and/or `vertical`, fallback notice) with unit tests, used on the P2I routes. Missing: `canAccess(vertical, module, minAccess)` with partial levels |
| 8 | ERP-011 P2I logic | ✅ | `dbeb66e`, `44eeed2` |
| 8 | ERP-021 BOM cost roll-up | ✅ | `3369bd2` |
| 8 | ERP-031 P2P workflow | ✅ | `db3ff0c` |
| 8 | ERP-041 O2C workflow | ✅ | `98179bb` |
| 8 | ERP-051 supply chain logic | ✅ | `353df59`, `dc2e031` |
| 8 | BYO-002 tool manifest + filter | ✅ | `manifest.ts`, `manifest.test.ts` |
| 8 | BYO-010 endpoint validation | ✅ | `registration/validation.ts` `probeEndpoint`: https only, no redirects, 10 s, reply capped at 1 MiB, URL and key never in errors |
| 8 | BYO-020 assembleAgentContext | ✅ | `context/assemble.ts`: pure; hub name and vertical, the user's id and role, and per-tool sections (`TOOL_SECTIONS`; plain chat gets all). Allowlist per section (inventory, the user's own orders, catalogue), plain values only, 200 items and 500 characters max, then erp-domain's consumer denylist (`@sapps/erp-domain/projection`). `contextAudit.test.ts` incl. a 500-case fast-check fuzz; 10 000 records in 0.25 ms (bench) |
| 8 | BYO-030 typed errors | ✅ | `routing/errors.ts`: four plain frozen objects with a literal `code`; compile-time exhaustive switch checked by `tsconfig.test.json`. BYO-010's `AgentEndpointError` moved to this type |
| 8 | UI-002 PWA shell | ✅ | `src/service-worker.ts` (SvelteKit's own service worker): precaches every build and static file plus the shell page, serves pages from the network with the cached shell as fallback, `/api/` network-first, old caches removed. `static/manifest.webmanifest` + icon. `lib/services/offlineQueue.ts`: actions taken offline kept in IndexedDB (idb-keyval, strict schema, max 500), counted in the queue counter. Playwright `ui/e2e/pwa.spec.ts`: offline first open of a nested route from the service worker in < 1.5 s; a queued action is still in IndexedDB after an offline reload; manifest served. Deviation: vite-plugin-pwa was dropped (it runs outside SvelteKit 3's client build and saw none of the app's files); asset URLs set to absolute so the shell works on nested routes. No UI action queues itself yet (the test enqueues through the e2e hook) |
| 8 | UI-011 hub shell layout | ✅ | App setup: `vite.config.ts` (SvelteKit 3 config, static SPA, Tailwind), `app.html`, root layout (no SSR). `(hub)/+layout` with `AppShell`: header (name, `SyncBadge`, `QueueCounter`), `OfflineBanner` on island, suspension banner, not-connected notice, `NavRail` from `lib/nav.ts` `navItemsFor` (rule pack decides). `+layout.ts` seeds stores from `tenancyApi` (strict schema, injected port) and sends draft to `/onboarding`, terminated to `/closed`. Tests: `ui/tests/shell.test.ts` (13, server-rendered) and Playwright `ui/e2e/shell.spec.ts` (4: offline banner, suspended disables agent input, BOM nav by vertical, agent panel island/online with history) in a new CI job. The e2e build alone (`--mode e2e`) exposes the stores to Playwright |
| 9 | ERP-060 projection audit | ✅ | `a484f8c`; consumer order, invoice, shipment views |
| 9 | ERP-061 cross-hub roundtrip | 🟡 | PO round trip in `crossHubPo.test.ts`; O2C and custody round trips not in this suite |
| 9 | BYO-011 registration lifecycle | ✅ | `registration/agentConfig.ts`: register, update, deregister, status; probe first, key kept only AES-GCM encrypted (store key derived from the Hub key). Deregister purges the activity log (BYO-050). Wired into `startHub` (`HubConfig.agent`) |
| 9 | BYO-031 dispatcher | ✅ | `routing/dispatcher.ts` `createToolDispatcher(domainApi)`: zod check, then the handler gets the parsed params; a thrown domain error becomes `DOMAIN_ERROR` (error name plus one cleaned line), runtime and driver errors become `InternalError`. `tools/catalogue.ts` holds the 11-tool `TOOL_MANIFEST` from the design. Real erp-domain handlers not wired yet (BYO-032) |
| 9 | UI-012 sync badge + conflict | 🟡 | `SyncBadge.svelte` only; no conflict panel |
| 9 | UI-013 onboarding wizard | ⬜ | |
| 9 | UI-020 P2I views | 🟡 | Routes `(hub)/hub/p2i/plans`, `plans/[id]`, `inventory` (403 page for a vertical without P2I, plus `VerticalGate module="P2I"`): plan list with status chips, plan detail (BOM link), inventory log with SKU, lot, reason and date filters, lot column when any item tracks lots, lot drawer, page sync badge from pending inventory changes. Data: UI `lib/services/domainApi.ts` (strict schemas, injected port) -> Hub `GET /api/p2i/...` (`hub-node/src/uiP2iRoutes.ts`, server-side P2I gate, strict query) -> erp-domain `plan-to-inventory/views.ts` (no actor DIDs, no lot metadata, capped lists). Playwright `ui/e2e/p2i.spec.ts` (Reseller 403, Manufacturer views, Farm lot column and drawer) against a mocked API. Gaps: "Execute plan" is shown disabled (no plan-execution service yet); no per-row sync badge on plans (plans are not replicated) |
| 9 | UI-021 BOM tree | ✅ | Routes `(hub)/hub/bom` (list) and `bom/[id]` (tree), 403 page plus `VerticalGate module="BOM"` for a vertical without BOM. `BOMTree` + recursive `BOMNode` (`<details>`, keyboard open and close): variant label (Bill of Materials, Recipe, Job Card) and headline figure (total cost, portion cost, labour minutes); Recipe and Job Card hide the raw total cost. Data: UI `domainApi.ts` `listBoms`/`getBom` (strict schemas, tree depth capped at 10) -> Hub `GET /api/bom`, `/api/bom/<id>` (`hub-node/src/uiBomRoutes.ts`, server-side BOM gate; shared `uiRouteKit.ts`) -> erp-domain `bom/views.ts`. Rand formatted by hand (`lib/bomLabels.ts`), same in every engine. Tests: `bomViews.test.ts`, `uiBomRoutes.test.ts`, `bomTree.test.ts`, Playwright `ui/e2e/bom.spec.ts` (Eatery Recipe, Workshop Job Card, Reseller 403, Manufacturer keyboard) |
| 9 | UI-022 P2P views | 🟡 | Routes `(hub)/hub/p2p` (list) and `p2p/[id]` (detail), `requireModule` + `VerticalGate module="P2P"`; path `/hub/p2p` (the nav link) instead of the spec's `/procure`. List: status filter chips, sort by supplier, value, age and status from the column headers (`aria-sort`, URL `?sort=&dir=`), `SyncRecord` per row, "Review" link on a conflict row. Detail: lines with ordered, received, invoiced and match state (icon + word), receipts accordion, invoices, `MatchExceptionAlert` when an exception is open, `ConflictPanel` (modal side panel, each difference in plain words, the differing row marked, Resolve per exception, disabled on a read-only Hub). Sync state (erp-domain `poSyncState`): open match exception = conflict, sent and not acknowledged = pending, draft = not sent. Data: UI `domainApi.ts` (strict schemas; new `post` port) -> Hub `GET /api/p2p/orders[/<id>]`, `POST /api/p2p/exceptions/<id>/resolve` (`hub-node/src/uiP2pRoutes.ts`; 409 on a suspended Hub or a second resolve) -> erp-domain `procure-to-pay/views.ts` (no actor DIDs, no lot ids, capped) and new `resolveMatchException` (the last open one moves a fully received PO to invoiced). Tests: `p2pViews.test.ts` (erp-domain, UI), `uiP2pRoutes.test.ts`, a resolve case in `uiServer.test.ts`, Playwright `ui/e2e/p2p.spec.ts` (alert vs no alert, conflict panel + Resolve, suspended Hub, sorting). Gap: the supplier shows as a short DID; there is no supplier name source yet |
| 9 | UI-023 O2C views | ✅ | Routes `(hub)/hub/o2c` (list), `o2c/[id]` (order or lease), `o2c/invoices/[id]` (invoice), `requireModule` + `VerticalGate module="O2C"`. `lib/o2cView.ts` `salesLayout` is the one place the vertical decides: Real Estate reads "Leases" with Lease Start, Lease End and Monthly Rent columns; other verticals get Order, Customer, Lines, Value, Created. A lease's detail shows its terms and hides the line items; an order shows lines with dispatched amounts, a dispatch accordion and its invoices. `AmendmentHistory` on the invoice: date, line, field, old, new, reason, who. "Who" is the roster name (new hub-tenancy `getHubUserName`, deactivated users too); the DID never leaves the Hub. Data: UI `domainApi.ts` (strict schemas) -> Hub `GET /api/o2c/orders[/<id>]`, `/api/o2c/invoices/<id>` (`hub-node/src/uiO2cRoutes.ts`) -> erp-domain `order-to-cash/views.ts` (no Hub id, no dispatcher DID, no lot ids). Tests: `o2cViews.test.ts` (erp-domain, UI), `uiO2cRoutes.test.ts`, a case in `uiServer.test.ts`, `activeHubUser.test.ts`, Playwright `ui/e2e/o2c.spec.ts` (Real Estate lease columns, Manufacturer standard columns, amendment panel). Notes: no sync badge (sales orders are not replicated); the list has a status filter but no column sort |
| 9 | UI-024 supply chain timeline | ⬜ | |
| 9 | UI-030 consumer shell | ⬜ | |
| 10 | BYO-032 full gateway | ✅ | `gateway.ts` `createAgentGateway`: init (tools by vertical and network mode), handleToolCall (permission, island guard, validate, dispatch, strip private fields, opt-in log). Only sessions it made are accepted. Wired into `startHub` (`HubConfig.agent`). Default tool handlers: `hub-node/src/agentDomainApi.ts` on erp-domain (purchase orders, dispatch, inventory levels, sales orders, BOM cost, production plans, lease drafts). No domain function yet, so `ToolNotSupported`: forecast_harvest, create_menu_item, check_reservation_availability, create_job_card. Owner decision: `roll_up_bom_cost` (Manufacturer, Farm) may return cost fields (`resultAllows: ["cost"]`); every other tool has costs removed, and margins, keys and roster are always removed |
| 10 | BYO-040 HTTPS client | ✅ | `outbound/agentClient.ts` `createAgentClient({ credentials })`: key read fresh per call (registry `getCredentials`), used only for that request; no `model` sent; session tools in OpenAI function shape; tool calls parsed; usage figures ignored. HTTP rules shared with the probe in `outbound/http.ts` (https only, no redirects, 60 s, 1 MiB, URL and key never in errors) |
| 10 | UI-031 EatOut app | ⬜ | |
| 10 | UI-032 catalogue | ⬜ | |
| 10 | UI-040 agent chat panel | ✅ | Route `(hub)/hub/agent/+page.svelte`; `ChatThread`, `ChatMessage`, `DomainRecordCard`; store `stores/agent.ts` (injected `AgentPort`, no fetch; strict reply schema; text plus record cards only; links built locally; offline keeps history). `ui/tests/agentChat.test.ts` (12, rendered with `svelte/server`): offline message and disabled input, back online with history, record cards, privacy snapshot (no endpoint, key or key reference; text escaped). Playwright island/online test with history in `ui/e2e/shell.spec.ts`. Connected to the Hub through the Hub-to-UI API (`lib/services/hubApi.ts`, `hub-node/src/uiServer.ts`) |
| 10 | P2P-041 P2P hardening | ✅ | `p2p-core/tests/hardening.test.ts` runs on every PR: PRIVATE block refused to anonymous and other peers, same answer as a missing block; B2B refused on a tampered or forged signature and on schema failure (before send and on receipt), nothing reaches the bus; the private key is in no keystore handle, keystore file, console output or bus event (key captured at creation); no `console.*` in `src`. Timed on localhost: B2B round trip < 500 ms (median of 5), DHT announce-then-find < 2 s. `pnpm -F @sapps/p2p-core bench`: validate 0.001 ms, sign 0.47 ms, verify 1.7 ms. Audit: no high or critical. Gitleaks in CI |
| 10 | TEN-030 tenancy hardening | ✅ | `hub-tenancy/tests/hardening.test.ts` runs on every PR: invite N+1 refused (1 and 2 blocks) with nobody added, also after a deactivation this month; a late Seednode ACK adds no seats and the purchase is `failed`; seats are not usable while the ACK is pending; a consumer cannot join the roster (zod and SQL CHECK), only roster users fill seats; the agent key and key reference are in no billing event, charge request, activity row or log line; `billing_events` UPDATE/DELETE refused, row unchanged; a suspended Hub takes no users. Invite with cap check < 10 ms (median of 200); `pnpm -F @sapps/hub-tenancy bench`: cap check 0.0001 ms, active count 0.31 ms, invite 1.0 ms. Note: there is no consumer account model yet, so "consumer never counted" is proven by the roster refusing them |
| 11 | BYO-050 activity log | ✅ | `activity_log` table (migrations 0004, 0005): tool name, outcome and duration AES-256-GCM encrypted (own key from the Hub signer); UPDATE always refused, DELETE refused except inside `purge`. `hub-tenancy` `agent/activityLog.ts` stores; `byo-agent` `logging/activityLog.ts` writes only when `telemetry_enabled` is on, and plugs into the gateway and the registry (deregister purges) |
| 11 | UI-050 accessibility audit | ⬜ | |
| 11 | UI-051 type safety check | ⬜ | |
| 11 | UI-052 consumer privacy suite | ⬜ | |
| 12 | BYO-060 BYO-Agent hardening | ✅ | `byo-agent/tests/hardening.test.ts` runs the checklist on every PR: no plaintext key in `agent_config`, no endpoint error built from a URL or key variable, no database driver in `byo-agent/src`, no agent field in `billing_events` or the DHT record, `activity_log` UPDATE/DELETE refused, zero rows after 10 calls with default telemetry. Timed checks: context assembly (10 000 records) < 50 ms, validation < 5 ms per call; `pnpm -F @sapps/byo-agent bench` measured 0.25 ms (real context assembly) and 0.006 ms. Audit: no high or critical (3 moderate). Gitleaks runs in CI (not installed locally) |
| 12 | BYO-061 vertical gating suite | ✅ | `byo-agent/tests/verticalGating.test.ts` (136 cases): every tool x every vertical. Denied: absent from the list (online and island) and a call gets `not_permitted` without the handler running. Allowed: listed and runs. Online-only tools in island mode: absent and `island_mode`; offline tools still run. Runs in CI with the Vitest suite |

## Work outside the wave list

Hub-to-UI API (`hub-node/src/uiServer.ts` `startUiServer(hub, { hubId, userDid, staticDir })`): loopback only; random bearer token shown once in the URL after `#`; Host and Origin checked, no CORS; JSON only, 256 KiB; `GET /api/hub` (name, vertical, status, live network mode), `POST /api/agent/chat` (one turn with tools via `hub.agent.converse`: runs the agent's tool calls through the gateway, up to 4 rounds, returns the answer and the stripped tool results); serves the UI build with the SPA shell and a CSP, no path escape. UI side `lib/services/hubApi.ts`: takes the token from `#token=` into sessionStorage and out of the address bar, plugs in the Tenancy API and the agent chat, polls status every 15 s. `hub.networkStatus()` gives the live mode. Start command: `SAPPS_KS_PASS=... pnpm hub --config hub.config.json` (builds the UI, then `hub-node/src/cli.ts` over `run.ts`): strict config file (example `hub-node/hub.config.example.json`, paths relative to it, no passphrase field), starts the Hub (offline without `network`: island mode, messages queued), makes a draft tenancy record if missing, starts the UI server, prints the URL, stops on Ctrl+C. On a Hub with no users, the start command makes `userDid` the first owner: hub-tenancy `bootstrapOwner` (write-once: only while the Hub has no users at all, draft or active Hub only; migration 0006 adds a unique index for one bootstrap user per Hub and a CHECK that it is an owner; no seat check, a draft Hub is not billed and activation needs a seat block). Gaps: a new Hub stays a draft until a seat block is bought and acknowledged, and no browser test runs the real Hub behind the real UI · `hub.agent.chat(session, { userDid, messages })`: active roster users only (role from the roster), no caller system messages; the first message is the Hub context from `assembleAgentContext` (name, vertical, inventory levels, the user's own non-draft orders; gathered in `hub-node/src/agentHubState.ts`) · BYO-Agent in `startHub` (`HubConfig.agent`, `hub.agent`, `hub-node/src/agentWiring.ts`): registry, gateway, encrypted activity log and HTTPS client on the Hub key and hub.db, bound to one tenancy Hub id; the key is never handed out; sessions follow `PeerDisconnected` / `PeerReconnected` · REQ-P2P-013 reconnect watcher and in-order queue drain (node.ts, outboundQueue.ts; transport injected) · B2B send and receive over libp2p streams with acknowledgements (`network/b2bTransport.ts`); a verified message already received is answered `duplicate` and counts as delivered · `startHub` creates the Hub's libp2p node (Hub key is the node identity), handler and transport from a `network` config (`hub-node`) · Hub presence: signed DHT announcement (on connect, on reconnect, every interval) and peer cache filled from verified records of connected Hubs (`network/presence.ts`, `HubConfig.announce`); what is announced (name, vertical, status) is read from the tenancy Hub record, capabilities from the vertical's rule pack, draft and terminated Hubs withdrawn; a tenancy status change (`onHubStatusChange`) or a new peer connection announces at once · CI (typecheck, migration drift, coverage, gitleaks, audit) · `@sapps/hub-node` `startHub` · keystore-backed custody signing · SQLite replay guard · addressee check · hub-tenancy migrations · zod 4 / vitest 4 / vite 8 upgrade.

## Critical path

P2P-001 ✅ → P2P-002 ✅ → P2P-010 ✅ → P2P-011 ✅ / P2P-012 ✅ → P2P-033 ✅ → ERP-001 ✅ → ERP-002 ✅ → ERP-031/051 ✅ → BYO-032 ✅ → BYO-060 ✅

The critical path is done. Open: the UI waves. No product catalogue exists in the ERP yet, so the chat context has none.
