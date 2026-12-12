/**
 * Simulated model of sApps P2P connections and failures (milestone G4-M3).
 *
 * No network. The REAL connect() (network/nat.ts), the REAL Seednode stage of defaultDialers, and the REAL
 * outbound queue + dispatch (send, startDrainLoop, drainNow) run against fake dialers, a fake node and a fake clock
 * (vi fake timers). Every random choice comes from one seeded PRNG (prng.ts), so a run replays from its seed.
 *
 * Invariants, checked on every run:
 *  I1 reachable  : the result matches an independent oracle: the first stage that can really connect wins; if none can, null.
 *  I2 time bound : connect() ends within stunMs + turnMs + seednodeMs (+5 ms slack), even when a dialer hangs.
 *  I3 right peer : the returned stream belongs to the wanted Hub (M7), never to another peer.
 *  I4 failover   : with 2 Seednodes, one dead and one good, and no earlier stage winning, the relay stage still connects.
 *  I5 never throws: connect() returns a result or null; null comes with exactly one NATTraversalFailed, a result with none.
 *  I6 no loss    : a queued B2B message is delivered exactly once or is visibly dead, never missing or doubled; FIFO per Hub.
 *                  Expected loss rules, from the real code (outboundQueue.ts):
 *                   - reconnect-driven drains (startDrainLoop, ignoreBackoff): each failing pass spends one attempt of the head
 *                     message per Hub; a message dies on its DEFAULT_MAX_ATTEMPTS-th failing pass. So dead = min(n, floor(F / max)).
 *                   - timer-driven drains (drainNow, backoff honoured): the retry window is the sum of the backoffs
 *                     2+4+8+16 s = 30 s with the default 5 attempts. An outage up to the window must lose nothing.
 *                   - Longer outages (or 5+ failing reconnects) end in status 'dead'. That is counted as a known limit, not a break.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import Database from "better-sqlite3";
import { createHash } from "node:crypto";
import { peerIdFromString } from "@libp2p/peer-id";
import type { Connection } from "@libp2p/interface";
import type { P2PCoreConfig } from "../../src/config.js";
import { createEventBus } from "../../src/messaging/bus.js";
import { connect, defaultDialers, peerIdFromDid, type NatDialers, type NatStage } from "../../src/network/nat.js";
import type { HubNode } from "../../src/network/node.js";
import { drainNow, send, startDrainLoop, type DispatchContext } from "../../src/messaging/dispatch.js";
import { DEFAULT_MAX_ATTEMPTS, getQueueItemsByStatus, initOutboundQueue, pendingCount } from "../../src/messaging/outboundQueue.js";
import { generateKeyPair, keyPairSigner, publicKeyToDID } from "../../src/identity/did.js";
import type { B2BTransaction } from "@sapps/shared-schemas";
import { makeRng, runSeed, type Rng } from "./prng.js";

// ---- world ------------------------------------------------------------------------------------------------------
type Dev = "desktop" | "browser" | "mobile";
type Net = "open" | "cone" | "symmetric" | "udpBlocked" | "only443";
type Transport = "tcp" | "webrtc" | "relay";
const DEVS: Dev[] = ["desktop", "browser", "mobile"];
const NETS: Net[] = ["open", "cone", "symmetric", "udpBlocked", "only443"];
const STAGES: NatStage[] = ["stun", "turn", "seednode"];
const udpOk = (n: Net) => n === "open" || n === "cone" || n === "symmetric";

const newDid = () => publicKeyToDID(generateKeyPair().publicKey);
const HUB_DID = newDid();
const HUB_ID = peerIdFromDid(HUB_DID);
const WRONG_ID = peerIdFromDid(newDid());
const SEED_IDS = [peerIdFromDid(newDid()), peerIdFromDid(newDid())];
const FROM_DID = newDid();
const HUB_DIDS = [newDid(), newDid()];
const signer = keyPairSigner(generateKeyPair());

// Feasibility = what the matrix and spec say can connect (browser and mobile have no direct or TURN path today: N6, N8).
const tcpFeasible = (c: { dev: Dev; net: Net }, h: { net: Net }) => c.dev === "desktop" && h.net === "open" && c.net !== "only443";
const stunFeasible = (c: { dev: Dev; net: Net }, h: { net: Net }) => tcpFeasible(c, h) || (c.dev === "desktop" && c.net === "cone" && h.net === "cone");
const turnFeasible = (c: { dev: Dev; net: Net }, h: { net: Net }, turn: boolean) => c.dev === "desktop" && turn && udpOk(c.net) && udpOk(h.net);

/** Every cell (device|network|transport) the model can represent, on the client side and on the Hub side. */
function representableCells(): Set<string> {
  const cells = new Set<string>();
  for (const dev of DEVS) for (const nc of NETS) for (const nh of NETS) {
    const c = { dev, net: nc }, h = { net: nh };
    const add = (t: Transport) => { cells.add(`${dev}|${nc}|${t}`); cells.add(`desktop|${nh}|${t}`); };
    if (stunFeasible(c, h)) add(tcpFeasible(c, h) ? "tcp" : "webrtc");
    if (turnFeasible(c, h, true)) add("webrtc");
    add("relay");
  }
  return cells;
}

// ---- scenario ---------------------------------------------------------------------------------------------------
type Kind = "ok" | "fail" | "failLate" | "hang" | "wrong" | "throw";
type Out = { kind: Kind; ms: number };
type SeedState = "ok" | "down" | "hang" | "wrong";
type Scenario = {
  client: { dev: Dev; net: Net }; hub: { net: Net }; turnConfigured: boolean;
  limits: Record<NatStage, number>; stun: Out; turn: Out; seeds: { state: SeedState; ms: number }[];
  resolveThrows: boolean; badDid: boolean;
};

function genScenario(i: number, rng: Rng): Scenario {
  // The first 225 runs walk every device x client network x Hub network x forced-failure step, so each cell is reached by design.
  const sys = i < 225;
  const client = sys ? { dev: DEVS[Math.floor(i / 75)]!, net: NETS[Math.floor(i / 15) % 5]! } : { dev: rng.pick(DEVS), net: rng.pick(NETS) };
  const hub = { net: sys ? NETS[Math.floor(i / 3) % 5]! : rng.pick(NETS) };
  const force = sys ? i % 3 : 0; // 0: none, 1: STUN fails, 2: STUN and TURN fail
  const turnConfigured = sys ? true : rng.chance(0.8);
  const limits = { stun: rng.int(30, 150), turn: rng.int(40, 300), seednode: rng.int(50, 400) };
  const bad = (): Kind => rng.pick(["fail", "fail", "failLate", "hang", "hang", "wrong", "throw"] as const);
  const stage = (feasible: boolean, limit: number, forced: boolean): Out => {
    if (feasible && !forced && (sys || rng.chance(0.75))) return { kind: "ok", ms: rng.int(0, limit - 5) };
    const kind = forced ? "fail" : bad();
    return { kind, ms: rng.int(0, limit + 30) };
  };
  const nSeeds = sys ? 1 : rng.int(1, 2);
  const seeds = Array.from({ length: nSeeds }, (_, k) => ({
    state: (sys && k === 0 ? "ok" : rng.pick(["ok", "ok", "down", "hang", "wrong"] as const)) as SeedState,
    ms: rng.int(0, limits.seednode - 5),
  }));
  return {
    client, hub, turnConfigured, limits,
    stun: stage(stunFeasible(client, hub), limits.stun, force >= 1),
    turn: stage(turnFeasible(client, hub, turnConfigured), limits.turn, force >= 2),
    seeds, resolveThrows: !sys && rng.chance(0.1), badDid: !sys && rng.chance(0.05),
  };
}

const config = (s: Scenario): P2PCoreConfig => ({
  listenAddrs: ["/ip4/127.0.0.1/tcp/0"], bootstrapPeers: [],
  iceServers: s.turnConfigured
    ? [{ urls: "stun:stun.example.test:3478" }, { urls: ["turn:turn.example.test:3478"], username: "u", credential: "c" }]
    : [{ urls: "stun:stun.example.test:3478" }],
  seednodeEndpoints: s.seeds.map((_, k) => `/dns4/seed${k + 1}.example.test/tcp/443/wss/p2p/${SEED_IDS[k]}`),
  dhtMode: "server",
  natTimeouts: { stunMs: s.limits.stun, turnMs: s.limits.turn, seednodeMs: s.limits.seednode },
  bootstrapTimeoutMs: 400, reconnectIntervalMs: 200, dhtQueryTimeoutMs: 1000, peerCacheTTLHours: 72,
  outboundRetry: { initialDelayMs: 5000, maxDelayMs: 3_600_000, maxAttempts: 48 },
});

// ---- fakes ------------------------------------------------------------------------------------------------------
type FakeStream = { tag: string };
const conn = (id: string) =>
  ({ remotePeer: peerIdFromString(id), close: async () => {}, newStream: async () => ({ tag: id }) as FakeStream }) as unknown as Connection;
const later = <T>(ms: number, f: () => T) => new Promise<T>((res, rej) => setTimeout(() => { try { res(f()); } catch (e) { rej(e); } }, ms));
const never = <T>() => new Promise<T>(() => {});

function fakeDialer(stage: NatStage, o: Out): (t: unknown, s: AbortSignal) => Promise<Connection> {
  return () => {
    switch (o.kind) {
      case "ok": return later(o.ms, () => conn(HUB_ID));
      case "wrong": return later(o.ms, () => conn(WRONG_ID));
      case "fail": return Promise.reject(new Error(`${stage} refused`));
      case "failLate": return later(o.ms, () => { throw new Error(`${stage} late failure`); });
      case "hang": return never(); // ignores the abort signal on purpose
      case "throw": throw new Error(`${stage} threw synchronously`);
    }
  };
}

/** A fake libp2p node: only dial() exists. It decides by which Seednode the circuit address runs through. */
function fakeNode(s: Scenario): HubNode {
  const dial = (ma: { toString(): string }, opts: { signal: AbortSignal }) => {
    const addr = ma.toString();
    const k = addr.includes("seed1.") ? 0 : 1;
    const seed = s.seeds[k]!;
    if (seed.state === "ok") return later(seed.ms, () => conn(HUB_ID));
    if (seed.state === "wrong") return later(seed.ms, () => conn(WRONG_ID));
    if (seed.state === "down") return Promise.reject(new Error("seednode down"));
    return new Promise<Connection>((_, rej) => opts.signal.addEventListener("abort", () => rej(new Error("aborted")))); // hang, well behaved
  };
  return { dial } as unknown as HubNode;
}

// ---- oracle -----------------------------------------------------------------------------------------------------
function seedWins(s: Scenario): boolean {
  // Promise.any takes the FIRST dial that succeeds: a wrong-peer answer that arrives first fails the stage (a known limit, see report).
  const live = s.seeds.map((x, k) => ({ ...x, k })).filter((x) => x.state === "ok" || x.state === "wrong").sort((a, b) => a.ms - b.ms || a.k - b.k);
  return live.length > 0 && live[0]!.state === "ok";
}
const expectedVia = (s: Scenario): NatStage | null =>
  s.stun.kind === "ok" ? "stun" : s.turn.kind === "ok" ? "turn" : seedWins(s) ? "seednode" : null;
const transportOf = (s: Scenario, via: NatStage): Transport => (via === "stun" ? (tcpFeasible(s.client, s.hub) ? "tcp" : "webrtc") : via === "turn" ? "webrtc" : "relay");

// ---- the system under test (swapped for planted faults) --------------------------------------------------------------
type Sut = {
  connect: typeof connect;
  wrapDialers?: (d: NatDialers) => NatDialers;
  cfgTweak?: (c: P2PCoreConfig) => P2PCoreConfig;
  dropFirstDelivery?: boolean;
};
const REAL: Sut = { connect };

type Violation = { run: number; seed: number; inv: string; detail: string };
type Report = { runs: number; violations: Violation[]; cells: Set<string>; representable: Set<string>; digest: string; stats: Record<string, number> };

async function settle<T>(p: Promise<T>): Promise<{ done: boolean; ok: boolean; v?: T; e?: unknown }> {
  let r: { done: boolean; ok: boolean; v?: T; e?: unknown } = { done: false, ok: false };
  p.then((v) => { r = { done: true, ok: true, v }; }, (e) => { r = { done: true, ok: false, e }; });
  for (let n = 0; !r.done && n < 5000; n++) {
    await vi.advanceTimersByTimeAsync(0);
    if (r.done) break;
    await vi.advanceTimersToNextTimerAsync();
  }
  return r;
}

const T0 = 1_800_000_000_000;
const uuid = (rng: Rng) => "xxxxxxxx-xxxx-4xxx-8xxx-xxxxxxxxxxxx".replace(/x/g, () => rng.int(0, 15).toString(16));
const windowMs = (() => { let w = 0; for (let n = 1; n < DEFAULT_MAX_ATTEMPTS; n++) w += Math.min(2 ** n, 3600) * 1000; return w; })();

async function runModel(base: number, runs: number, sut: Sut): Promise<Report> {
  const violations: Violation[] = [];
  const cells = new Set<string>();
  const hash = createHash("sha256");
  const stats: Record<string, number> = { connected: 0, refused: 0, i4Applicable: 0, queueRuns: 0, queueMsgs: 0, knownLimitDeadMsgs: 0, wrongSeedFirstLimit: 0 };

  for (let i = 0; i < runs; i++) {
    const seed = runSeed(base, i);
    const rng = makeRng(seed);
    const vio = (inv: string, detail: string) => violations.push({ run: i, seed, inv, detail });
    vi.setSystemTime(T0 + i * 1000);

    // ---- connect ----
    const s = genScenario(i, rng);
    const cfg = config(s);
    const node = fakeNode(s);
    let dialers: NatDialers = {
      stun: fakeDialer("stun", s.stun), turn: fakeDialer("turn", s.turn), seednode: defaultDialers(node, sut.cfgTweak ? sut.cfgTweak(cfg) : cfg).seednode,
    };
    if (sut.wrapDialers) dialers = sut.wrapDialers(dialers);
    const bus = createEventBus();
    let failedEvents = 0;
    bus.on("NATTraversalFailed", () => { failedEvents++; });
    const did = s.badDid ? "did:key:zNotAKey" : HUB_DID;
    const start = Date.now();
    const out = await settle((async () =>
      sut.connect(node, did, sut.cfgTweak ? sut.cfgTweak(cfg) : cfg, {
        bus, dialers,
        resolve: async () => { if (s.resolveThrows) throw new Error("resolver down"); return ["/ip4/203.0.113.9/tcp/4001"]; },
      }))());
    const elapsed = Date.now() - start;
    const bound = s.limits.stun + s.limits.turn + s.limits.seednode + 5;

    const want = s.badDid ? null : expectedVia(s);
    const res = out.ok ? out.v : undefined;
    if (!out.done) vio("I2", `connect() did not finish; the stage limits did not stop it`);
    else if (!out.ok) vio("I5", `connect() threw: ${String(out.e)}`);
    else {
      if (elapsed > bound) vio("I2", `took ${elapsed} ms, bound ${bound} ms`);
      if (res && (res.stream as unknown as FakeStream).tag !== HUB_ID) vio("I3", `returned a stream of peer ${(res.stream as unknown as FakeStream).tag}`);
      if ((res?.via ?? null) !== want) vio("I1", `expected ${want}, got ${res?.via ?? null}`);
      if (failedEvents !== (res ? 0 : 1)) vio("I5", `NATTraversalFailed emitted ${failedEvents} time(s) for ${res ? "a result" : "null"}`);
      // I4: 2 Seednodes, one dead, one good, no earlier stage wins: the relay must connect.
      const dead = (x: { state: SeedState }) => x.state === "down" || x.state === "hang";
      if (!s.badDid && s.seeds.length === 2 && s.seeds.some(dead) && s.seeds.some((x) => x.state === "ok") && s.stun.kind !== "ok" && s.turn.kind !== "ok") {
        stats.i4Applicable!++;
        if (!res || res.via !== "seednode") vio("I4", `a dead Seednode was not skipped: got ${res?.via ?? null}`);
      }
      if (s.seeds.some((x) => x.state === "wrong") && s.seeds.some((x) => x.state === "ok") && !seedWins(s)) stats.wrongSeedFirstLimit!++;
      if (res) {
        stats.connected!++;
        const t = transportOf(s, res.via);
        cells.add(`${s.client.dev}|${s.client.net}|${t}`);
        cells.add(`desktop|${s.hub.net}|${t}`);
      } else stats.refused!++;
    }
    hash.update(`${i}:${res?.via ?? "null"}:${elapsed};`);

    // ---- queue ----
    const q = await runQueue(i, rng, sut, vio, stats);
    hash.update(q);
  }
  return { runs, violations, cells, representable: representableCells(), digest: hash.digest("hex").slice(0, 16), stats };
}

async function runQueue(i: number, rng: Rng, sut: Sut, vio: (inv: string, d: string) => void, stats: Record<string, number>): Promise<string> {
  const t0 = T0 + i * 1000;
  vi.setSystemTime(t0);
  const db = new Database(":memory:");
  initOutboundQueue(db);
  const bus = createEventBus();
  const L = rng.pick([0, rng.int(1, 20_000), rng.int(20_000, 40_000), rng.int(40_000, 120_000)]);
  const outageEnd = t0 + L;
  const log: string[] = []; // transaction ids the far Hub received, in order
  let dropped = false;
  const transport = async (_to: string, env: string) => {
    if (Date.now() < outageEnd) throw new Error("peer unreachable");
    const id = (JSON.parse(JSON.parse(env).payload) as { transactionId: string }).transactionId;
    if (sut.dropFirstDelivery && !dropped) { dropped = true; return; } // planted fault: says delivered, loses it
    log.push(id);
  };
  const ctx: DispatchContext = { signer, db, bus, transport };

  const ids = new Map<string, string[]>();
  const nHubs = rng.int(1, 2);
  for (let h = 0; h < nHubs; h++) {
    const list: string[] = [];
    for (let k = rng.int(1, 4); k > 0; k--) {
      const tx: B2BTransaction = {
        "@context": "https://sApps.io/vocab/v1", type: "B2BTransaction", transactionId: uuid(rng), fromHub: FROM_DID, toHub: HUB_DIDS[h]!,
        vertical: "Farm", module: "P2P", payload: { k }, signedBy: `${FROM_DID}#${FROM_DID.slice("did:key:".length)}`, timestamp: new Date().toISOString(),
      };
      await send(HUB_DIDS[h]!, tx, ctx);
      list.push(tx.transactionId);
    }
    ids.set(HUB_DIDS[h]!, list);
  }
  const all = [...ids.values()].flat();
  const mode = rng.pick(["reconnect", "poll"] as const);
  let failingPasses = 0;

  if (mode === "reconnect") {
    const stop = startDrainLoop(ctx);
    const F = L > 1 ? rng.int(0, 7) : 0;
    const times = Array.from({ length: F }, () => rng.int(1, L - 1)).sort((a, b) => a - b);
    for (const t of times) { vi.setSystemTime(t0 + t); bus.emit("PeerReconnected", { peerId: "p" }); await vi.advanceTimersByTimeAsync(0); failingPasses++; }
    vi.setSystemTime(outageEnd + 1); bus.emit("PeerReconnected", { peerId: "p" }); await vi.advanceTimersByTimeAsync(0);
    stop();
  } else {
    const step = rng.int(2, 10) * 1000;
    for (let t = 0; t <= L + 600_000; t += step) {
      vi.setSystemTime(t0 + t);
      await drainNow(ctx);
      if (t > L && pendingCount(db) === 0) break;
    }
  }

  // ---- I6 ----
  const dead = new Set(getQueueItemsByStatus(db, "dead").map((r) => (JSON.parse(r.message) as { transactionId: string }).transactionId));
  const deliveredRows = getQueueItemsByStatus(db, "delivered").map((r) => (JSON.parse(r.message) as { transactionId: string }).transactionId);
  if (pendingCount(db) !== 0) vio("I6", `${pendingCount(db)} message(s) still pending at the end (stuck)`);
  for (const id of all) {
    const n = log.filter((x) => x === id).length;
    if (n + (dead.has(id) ? 1 : 0) !== 1) vio("I6", `message ${id}: received ${n} time(s), dead=${dead.has(id)}; must be exactly one of the two`);
  }
  for (const id of deliveredRows) if (!log.includes(id)) vio("I6", `message ${id} is marked delivered but the far Hub never got it`);
  for (const [hub, list] of ids) {
    const got = log.filter((x) => list.includes(x));
    const order = list.filter((x) => got.includes(x));
    if (got.join() !== order.join()) vio("I6", `delivery order to ${hub.slice(-6)} differs from send order`);
    const d = list.filter((x) => dead.has(x)).length;
    if (mode === "reconnect" && L > 0) {
      const exp = Math.min(list.length, Math.floor(failingPasses / DEFAULT_MAX_ATTEMPTS));
      if (d !== exp) vio("I6", `${failingPasses} failing reconnect passes: expected ${exp} dead message(s) for a Hub, got ${d}`);
    }
    if (mode === "poll" && L <= windowMs && d > 0) vio("I6", `outage ${L} ms is inside the ${windowMs} ms retry window but ${d} message(s) died`);
  }
  stats.queueRuns!++;
  stats.queueMsgs! += all.length;
  stats.knownLimitDeadMsgs! += dead.size;
  db.close();
  return `${mode}:${L}:${all.length}:${dead.size}:${log.length};`;
}

// ---- tests ------------------------------------------------------------------------------------------------------
const BASE_SEED = Number(process.env.MODEL_SEED ?? 20260101);
const RUNS = Number(process.env.MODEL_RUNS ?? 1000);

beforeAll(() => { vi.useFakeTimers(); });
afterAll(() => { vi.useRealTimers(); });

describe("connectivity model", () => {
  it("holds I1-I6 over seeded runs, and is deterministic", async () => {
    const a = await runModel(BASE_SEED, RUNS, REAL);
    const b = await runModel(BASE_SEED, RUNS, REAL);
    const missing = [...a.representable].filter((c) => !a.cells.has(c)).sort();
    const line = `model: ${a.runs} runs, ${a.violations.length} violations, ${a.cells.size} cells hit`;
    console.log(line);
    console.log(`model detail: seed=${BASE_SEED} digest=${a.digest} representable=${a.representable.size} missing=[${missing.join(", ")}] retryWindowMs=${windowMs} stats=${JSON.stringify(a.stats)}`);
    for (const v of a.violations.slice(0, 10)) console.log(`VIOLATION run=${v.run} runSeed=${v.seed} ${v.inv}: ${v.detail}`);
    expect(a.violations).toEqual([]);
    expect(missing).toEqual([]);
    expect(b.digest).toBe(a.digest);
    expect(b.violations.length).toBe(0);
  }, 300_000);

  // Planted faults: the model MUST report each one, or it cannot be trusted when it says 0.
  const plants: { name: string; inv: string; sut: Sut }[] = [
    {
      name: "a peer check that is skipped (a wrong peer is let through)", inv: "I3",
      sut: { connect, wrapDialers: (d) => Object.fromEntries(STAGES.map((st) => [st, async (t: never, s: AbortSignal) => {
        const c = await d[st](t, s);
        return { remotePeer: peerIdFromString(HUB_ID), close: async () => {}, newStream: (...a: never[]) => (c.newStream as (...x: never[]) => unknown)(...a) } as unknown as Connection;
      }])) as NatDialers },
    },
    { name: "a stage that ignores its time limit", inv: "I2", sut: { connect, cfgTweak: (c) => ({ ...c, natTimeouts: { stunMs: c.natTimeouts.stunMs * 3, turnMs: c.natTimeouts.turnMs * 3, seednodeMs: c.natTimeouts.seednodeMs * 3 } }) } },
    { name: "a connect() that throws on failure", inv: "I5", sut: { connect: async (...a) => { const r = await connect(...a); if (!r) throw new Error("boom"); return r; } } },
    { name: "a relay stage that tries only the first Seednode", inv: "I4", sut: { connect, cfgTweak: (c) => ({ ...c, seednodeEndpoints: c.seednodeEndpoints.slice(0, 1) }) } },
    { name: "a queue that drops a delivered message", inv: "I6", sut: { connect, dropFirstDelivery: true } },
  ];
  it.each(plants)("planted fault is caught: $name -> $inv", async ({ inv, sut }) => {
    const r = await runModel(BASE_SEED, 400, sut);
    console.log(`planted ${inv}: ${r.violations.length} violation(s) in 400 runs, first: ${JSON.stringify(r.violations.find((v) => v.inv === inv))}`);
    expect(r.violations.some((v) => v.inv === inv)).toBe(true);
  }, 300_000);
});
