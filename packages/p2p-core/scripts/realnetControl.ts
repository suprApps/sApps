// `realnet.ts control`: send a signed start/stop/restart to a host agent, then time how long the service takes to be healthy again.
//
// Healthy = a fresh DID sign-in to the Hub through the Seednode circuit works. That one check is true only when the
// Seednode accepts the dial AND the Hub holds its relay slot, so it is the health test for both services.
// A run passes when the service was seen DOWN and then seen healthy again, within `maxMs` of the command.
import { createEventBus } from "../src/messaging/bus.js";
import { signIn } from "../src/network/clientAuth.js";
import { ControlError, sendControl, type ControlCommand } from "../src/network/control.js";
import { createNode, startNode, stopNode, type HubNode } from "../src/network/node.js";
import type { Signer } from "../src/identity/did.js";
import { publicKeyToDID } from "../src/identity/did.js";
import type { P2PCoreConfig } from "../src/config.js";
import { hubPeerId } from "./realnetFlow.js";
import type { Report } from "./realnetFlow.js";
import type { RealnetArgs } from "./realnetLib.js";

export type RunResult = { run: number; pass: boolean; ms: number | null; sawDown: boolean; reason?: string };

export type RunnerDeps = {
  /** Send the signed command. Throws on refusal or no answer. */
  send(): Promise<void>;
  /** One health probe. Never throws. */
  probe(): Promise<{ ok: boolean; error?: string }>;
  runs: number;
  maxMs: number;
  pollMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  report: Report;
};

const msg = (e: unknown): string => (e instanceof Error ? e.message : String(e)).slice(0, 300);

/** Run `runs` times, one after another. Returns every result; `pass` is true only if all passed. */
export async function runControlRuns(d: RunnerDeps): Promise<{ pass: boolean; results: RunResult[] }> {
  const now = d.now ?? Date.now;
  const sleep = d.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const pollMs = d.pollMs ?? 250;
  const results: RunResult[] = [];
  for (let run = 1; run <= d.runs; run++) {
    // Before the command the service must be healthy, or the timing means nothing. Not counted in `ms`.
    const readyBy = now() + 60_000;
    let ready = (await d.probe()).ok;
    while (!ready && now() < readyBy) { await sleep(1_000); ready = (await d.probe()).ok; }
    if (!ready) {
      const r: RunResult = { run, pass: false, ms: null, sawDown: false, reason: "not_healthy_before_command" };
      d.report("run", { ...r });
      results.push(r);
      break;
    }
    const t0 = now();
    let r: RunResult;
    try {
      await d.send();
      const answeredMs = now() - t0;
      d.report("control_done", { run, answeredMs });
      let sawDown = false;
      r = { run, pass: false, ms: null, sawDown, reason: "not_healthy_in_time" };
      while (now() - t0 <= d.maxMs) {
        const p = await d.probe();
        if (!p.ok) sawDown = true;
        else if (sawDown) {
          const ms = now() - t0;
          r = { run, pass: ms < d.maxMs, ms, sawDown };
          break;
        }
        await sleep(pollMs);
      }
      if (!r.pass && r.ms === null) r = { run, pass: false, ms: null, sawDown, reason: sawDown ? "not_healthy_in_time" : "never_went_down" };
    } catch (error) {
      r = { run, pass: false, ms: null, sawDown: false, reason: error instanceof ControlError ? error.code : msg(error) };
    }
    d.report("run", { ...r, maxMs: d.maxMs });
    results.push(r);
    if (!r.pass) break;
    await sleep(2_000);
  }
  return { pass: results.length === d.runs && results.every((r) => r.pass), results };
}

const clientNetwork = (): P2PCoreConfig => ({
  listenAddrs: [], bootstrapPeers: [], iceServers: [], seednodeEndpoints: [], dhtMode: "client",
  natTimeouts: { stunMs: 3_000, turnMs: 5_000, seednodeMs: 10_000 }, bootstrapTimeoutMs: 1_000, reconnectIntervalMs: 60_000,
  dhtQueryTimeoutMs: 5_000, peerCacheTTLHours: 72, outboundRetry: { initialDelayMs: 5_000, maxDelayMs: 3_600_000, maxAttempts: 48 },
});

/** Addresses to reach the host agent: the one given, else its circuit address on the Seednode. */
export const hostAddrs = (a: Pick<RealnetArgs, "host" | "seed" | "hostDid">): string[] =>
  a.host ? [a.host] : [`${a.seed!}/p2p-circuit/p2p/${hubPeerId(a.hostDid!)}`];

/** The real run: a client node, the signed command, sign-in probes. Exit code 0 only when every run passed. */
export async function runControl(args: RealnetArgs, signer: Signer, out: Report): Promise<number> {
  out("start", { mode: "control", node: process.version, controller: publicKeyToDID(signer.publicKey), service: args.service, action: args.action, runs: args.runs, maxMs: args.maxMs });
  let node: HubNode | null = null;
  try {
    node = await createNode(clientNetwork(), { identity: signer });
    await startNode(node, createEventBus());
    const n = node;
    const probe = async () => {
      try {
        await signIn(n, { did: args.hubDid!, addrs: [`${args.seed!}/p2p-circuit/p2p/${hubPeerId(args.hubDid!)}`] }, signer, { signal: AbortSignal.timeout(2_500) });
        return { ok: true };
      } catch (error) {
        return { ok: false, error: msg(error) };
      }
    };
    const send = async () => {
      await sendControl(n, { did: args.hostDid!, addrs: hostAddrs(args) }, signer, args.action as ControlCommand, args.service!, { signal: AbortSignal.timeout(10_000) });
    };
    const { pass, results } = await runControlRuns({ send, probe, runs: args.runs, maxMs: args.maxMs, report: out });
    out("final", { pass, runs: results.length, msEach: results.map((r) => r.ms) });
    return pass ? 0 : 1;
  } catch (error) {
    out("final", { pass: false, reason: msg(error) });
    return 1;
  } finally {
    if (node) await stopNode(node).catch(() => {});
  }
}
