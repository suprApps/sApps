// The monitor with a fake fetcher and a fake clock: no network.
import { describe, it, expect } from "vitest";
import { createMonitor, type StatusFetcher } from "../src/network/monitor.js";
import { signStatusReport, StatusError, type StatusReport } from "../src/network/status.js";
import { generateKeyPair, keyPairSigner, publicKeyToDID } from "../src/identity/did.js";

function fleet(n: number) {
  const nodes = Array.from({ length: n }, () => {
    const signer = keyPairSigner(generateKeyPair());
    return { signer, did: publicKeyToDID(signer.publicKey) };
  });
  const dead = new Set<string>();
  let clock = 1_000;
  const calls: string[] = [];
  const fetch: StatusFetcher = async (target) => {
    calls.push(target.did);
    if (dead.has(target.did)) throw new StatusError("unreachable", "down");
    const s = nodes.find((x) => x.did === target.did)!.signer;
    return signStatusReport(s, { role: "hub", mode: "online", peers: 1, queue: null, uptimeSec: 1, version: "1", at: new Date(clock).toISOString(), nonce: "a".repeat(32) }) satisfies StatusReport;
  };
  const changes: string[] = [];
  const monitor = createMonitor({
    targets: nodes.map((x) => ({ did: x.did, addrs: ["/ip4/127.0.0.1/tcp/1"] })), fetch, now: () => clock,
    onChange: (t, from, to) => changes.push(`${t.did.slice(-6)}:${from}>${to}`),
  });
  return { nodes, dead, monitor, calls, changes, tick: (ms = 10_000) => { clock += ms; } };
}

describe("monitor", () => {
  it("starts unknown, then everything is up after one good poll", async () => {
    const f = fleet(5);
    expect(f.monitor.health().every((h) => h.state === "unknown")).toBe(true);
    await f.monitor.pollOnce();
    expect(f.monitor.health().every((h) => h.state === "up" && h.report !== null)).toBe(true);
  });

  it("a killed node is down within 3 polls; the other 4 stay up; a revived node is up again", async () => {
    const f = fleet(5);
    await f.monitor.pollOnce();
    const victim = f.nodes[2]!.did;
    f.dead.add(victim);
    await f.monitor.pollOnce();
    await f.monitor.pollOnce();
    expect(f.monitor.stateOf(victim)).toBe("up"); // two misses are not enough
    await f.monitor.pollOnce();
    expect(f.monitor.stateOf(victim)).toBe("down");
    expect(f.monitor.health().filter((h) => h.state === "up")).toHaveLength(4);
    expect(f.monitor.health().find((h) => h.target.did === victim)?.lastError).toBe("unreachable");
    f.dead.delete(victim);
    f.tick();
    await f.monitor.pollOnce();
    expect(f.monitor.stateOf(victim)).toBe("up");
    expect(f.monitor.health().find((h) => h.target.did === victim)).toMatchObject({ misses: 0, lastOkAt: 11_000, lastError: null });
  });

  it("a single miss then a good poll resets the count", async () => {
    const f = fleet(1);
    const did = f.nodes[0]!.did;
    await f.monitor.pollOnce();
    f.dead.add(did);
    await f.monitor.pollOnce();
    await f.monitor.pollOnce();
    f.dead.delete(did);
    await f.monitor.pollOnce();
    f.dead.add(did);
    await f.monitor.pollOnce();
    await f.monitor.pollOnce();
    expect(f.monitor.stateOf(did)).toBe("up");
  });

  it("memory stays one record per target, and it only ever calls the fetcher", async () => {
    const f = fleet(5);
    for (let i = 0; i < 50; i++) await f.monitor.pollOnce();
    expect(f.monitor.health()).toHaveLength(5);
    expect(f.calls).toHaveLength(250);
  });

  it("refuses a bad threshold and duplicate targets", () => {
    const f = fleet(1);
    const t = { did: f.nodes[0]!.did, addrs: ["/ip4/127.0.0.1/tcp/1"] };
    expect(() => createMonitor({ targets: [t], fetch: async () => { throw new Error("x"); }, missThreshold: 0 })).toThrow(RangeError);
    expect(() => createMonitor({ targets: [t, t], fetch: async () => { throw new Error("x"); } })).toThrow(/duplicate/);
  });

  it("start() polls on a timer and stop() ends it", async () => {
    const f = fleet(2);
    const m = createMonitor({ targets: f.nodes.map((x) => ({ did: x.did, addrs: ["/ip4/127.0.0.1/tcp/1"] })), fetch: async (t) => { f.calls.push(t.did); throw new Error("x"); }, intervalMs: 20 });
    m.start();
    await new Promise((r) => setTimeout(r, 120));
    m.stop();
    const n = f.calls.length;
    expect(n).toBeGreaterThanOrEqual(4);
    await new Promise((r) => setTimeout(r, 60));
    expect(f.calls.length).toBe(n);
    expect(m.health().every((h) => h.state === "down")).toBe(true);
  });
});
