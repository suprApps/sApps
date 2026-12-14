// The control CLI: argument parsing and the run loop (fake clock, fake send and probe).
import { describe, expect, it } from "vitest";
import { hostAddrs, runControlRuns } from "../scripts/realnetControl.js";
import { parseRealnetArgs, RealnetUsageError } from "../scripts/realnetLib.js";

const SEED = "/dns4/seed.daup.co.za/tcp/443/tls/ws/p2p/12D3KooWabc";
const HUB = "did:key:z6MkhaXgBZDvotDkL5257faiztiGiC2QtKLGpbnnEGta2doK";
const HOST = "did:key:z6MkpTHR8VNsBxYAAWHut2Geadd9jSwuBV8xRoAnwWsdvktH";
const ok = ["control", "--seed", SEED, "--hub-did", HUB, "--host-did", HOST, "--service", "hub"];

describe("control arguments", () => {
  it("defaults: restart, 3 runs, 30 s, its own key file", () => {
    expect(parseRealnetArgs(ok)).toMatchObject({ mode: "control", action: "restart", runs: 3, maxMs: 30_000, keyFile: ".realnet/control.key.json", service: "hub", host: null });
  });
  it("refuses a missing flag, an unknown service or action, a bad run count and a non-did", () => {
    expect(() => parseRealnetArgs(["control", "--seed", SEED])).toThrow(RealnetUsageError);
    expect(() => parseRealnetArgs([...ok.slice(0, -1), "database"])).toThrow(/hub or seednode/);
    expect(() => parseRealnetArgs([...ok, "--action", "rm"])).toThrow(/start, stop or restart/);
    expect(() => parseRealnetArgs([...ok, "--runs", "0"])).toThrow(/--runs/);
    expect(() => parseRealnetArgs(ok.map((a) => (a === HOST ? "did:web:x" : a)))).toThrow(/did:key/);
    expect(() => parseRealnetArgs([...ok, "--host", "/ip4/1.2.3.4/tcp/1"])).toThrow(/p2p/);
  });
  it("host address: the one given, else the circuit address on the Seednode", () => {
    expect(hostAddrs({ host: "/ip4/1.2.3.4/tcp/1/p2p/X", seed: SEED, hostDid: HOST })).toEqual(["/ip4/1.2.3.4/tcp/1/p2p/X"]);
    const [a] = hostAddrs({ host: null, seed: SEED, hostDid: HOST });
    expect(a).toMatch(new RegExp(`^${SEED}/p2p-circuit/p2p/12D3Koo`));
  });
});

/** A fake clock; the service is "down" between downFrom and upAt (ms after the command). */
function scenario(o: { downFrom: number; upAt: number; sendFails?: boolean }) {
  let t = 0;
  let sentAt: number | null = null;
  const lines: Array<[string, Record<string, unknown>]> = [];
  return {
    lines,
    deps: {
      now: () => t,
      sleep: async (ms: number) => { t += ms; },
      send: async () => { if (o.sendFails) throw new Error("no answer"); sentAt = t; },
      probe: async () => {
        const dt = sentAt === null ? -1 : t - sentAt;
        return dt >= o.downFrom && dt < o.upAt ? { ok: false, error: "down" } : { ok: true };
      },
      report: (stage: string, data: Record<string, unknown> = {}) => { lines.push([stage, data]); },
    },
  };
}
// each run: sentAt resets, so a second run is "down" again relative to its own send
const rerun = (o: Parameters<typeof scenario>[0]) => {
  const s = scenario(o);
  const send = s.deps.send;
  return { ...s, deps: { ...s.deps, send } };
};

describe("control run loop", () => {
  it("passes when the service goes down and is healthy again under the limit; prints ms per run", async () => {
    const s = rerun({ downFrom: 250, upAt: 5_000 });
    const r = await runControlRuns({ ...s.deps, runs: 1, maxMs: 30_000 });
    expect(r.pass).toBe(true);
    expect(r.results[0]!.ms).toBeGreaterThanOrEqual(5_000);
    expect(r.results[0]!.ms).toBeLessThan(30_000);
    expect(s.lines.find(([k]) => k === "run")![1]).toMatchObject({ pass: true, sawDown: true });
  });
  it("fails when it comes back too late, or never went down, or the command is refused", async () => {
    const late = await runControlRuns({ ...rerun({ downFrom: 250, upAt: 40_000 }).deps, runs: 1, maxMs: 30_000 });
    expect(late.pass).toBe(false);
    expect(late.results[0]).toMatchObject({ reason: "not_healthy_in_time", ms: null });
    const never = await runControlRuns({ ...rerun({ downFrom: 1e9, upAt: 1e9 }).deps, runs: 1, maxMs: 3_000 });
    expect(never.results[0]).toMatchObject({ pass: false, reason: "never_went_down" });
    const refused = await runControlRuns({ ...rerun({ downFrom: 0, upAt: 1, sendFails: true }).deps, runs: 1, maxMs: 3_000 });
    expect(refused.results[0]).toMatchObject({ pass: false, reason: "no answer" });
  });
  it("a run that is too slow stops the series: later runs are not made", async () => {
    const r = await runControlRuns({ ...rerun({ downFrom: 250, upAt: 40_000 }).deps, runs: 3, maxMs: 30_000 });
    expect(r.results).toHaveLength(1);
    expect(r.pass).toBe(false);
  });
});
