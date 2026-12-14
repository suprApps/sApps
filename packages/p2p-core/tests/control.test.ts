// Signed start/stop/restart over real libp2p streams: 1 accept, 7 refusals, an audit row for each, no shell.
import { describe, it, expect, afterEach } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { createEventBus } from "../src/messaging/bus.js";
import { MemoryReplayGuard } from "../src/messaging/replayGuard.js";
import type { P2PCoreConfig } from "../src/config.js";
import { createNode, startNode, stopNode, type HubNode } from "../src/network/node.js";
import { readFrame, writeFrame } from "../src/network/b2bTransport.js";
import {
  CONTROL_REFUSAL, ControlError, MemoryAuditSink, registerControlHandler, SAPPS_CONTROL_PROTOCOL, sendControl, type LifecycleExecutor,
} from "../src/network/control.js";
import { AuthChallengeSchema, signAuthProof } from "../src/identity/authProof.js";
import { generateKeyPair, keyPairSigner, publicKeyToDID, type Signer } from "../src/identity/did.js";

const config = (): P2PCoreConfig => ({
  listenAddrs: ["/ip4/127.0.0.1/tcp/0"], bootstrapPeers: [], iceServers: [], seednodeEndpoints: [], dhtMode: "server",
  natTimeouts: { stunMs: 1_500, turnMs: 300, seednodeMs: 300 }, bootstrapTimeoutMs: 300, reconnectIntervalMs: 150,
  dhtQueryTimeoutMs: 1_000, peerCacheTTLHours: 72, outboundRetry: { initialDelayMs: 5_000, maxDelayMs: 3_600_000, maxAttempts: 48 },
});

const running: HubNode[] = [];
const stops: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(stops.splice(0).map((s) => s().catch(() => {})));
  await Promise.all(running.splice(0).map((n) => stopNode(n)));
});

async function peer() {
  const signer: Signer = keyPairSigner(generateKeyPair());
  const node = await createNode(config(), { identity: signer });
  running.push(node);
  await startNode(node, createEventBus());
  return { signer, did: publicKeyToDID(signer.publicKey), node, addrs: node.getMultiaddrs().map((a) => a.toString()) };
}

function fakeExecutor() {
  const calls: string[] = [];
  const executor: LifecycleExecutor = {
    start: async (s) => { calls.push(`start:${s}`); },
    stop: async (s) => { calls.push(`stop:${s}`); },
    restart: async (s) => { calls.push(`restart:${s}`); },
  };
  return { calls, executor };
}

async function setup(opts: { allow?: "controller" | "nobody"; now?: () => Date; makeNonce?: () => string; executor?: LifecycleExecutor } = {}) {
  const controller = await peer();
  const host = await peer();
  const audit = new MemoryAuditSink();
  const fake = fakeExecutor();
  stops.push(await registerControlHandler(host.node, host.signer, {
    allow: () => (opts.allow === "nobody" ? [] : [controller.did]), services: ["hub", "seednode"], executor: opts.executor ?? fake.executor, audit,
    claims: new MemoryReplayGuard(), limits: { rate: { control: { burst: 100, perSec: 100 } } },
    ...(opts.now ? { now: opts.now } : {}), ...(opts.makeNonce ? { makeNonce: opts.makeNonce } : {}),
  }));
  return { controller, host, audit, calls: fake.calls, target: { did: host.did, addrs: host.addrs } };
}

/** Open a control stream by hand: read the challenge, let `answer` build the reply frame, return what the host said. */
async function raw(from: HubNode, host: { addrs: string[] }, answer: (c: ReturnType<typeof AuthChallengeSchema.parse>) => unknown): Promise<string> {
  const { multiaddr } = await import("@multiformats/multiaddr");
  const conn = await from.dial(multiaddr(host.addrs[0]!));
  const stream = await conn.newStream(SAPPS_CONTROL_PROTOCOL);
  const signal = AbortSignal.timeout(5_000);
  const challenge = AuthChallengeSchema.parse(JSON.parse(await readFrame(stream, 1024, signal)));
  await writeFrame(stream, JSON.stringify(answer(challenge)));
  const reply = await readFrame(stream, 1024, signal);
  await stream.close().catch(() => {});
  return reply;
}

describe("signed lifecycle control", () => {
  it("accepts: an allowed DID restarts a known service; the executor runs once; one ok row", async () => {
    const { controller, target, calls, audit } = await setup();
    const done = await sendControl(controller.node, target, controller.signer, "restart", "hub");
    expect(done).toEqual({ type: "ControlDone", action: "restart:hub" });
    expect(calls).toEqual(["restart:hub"]);
    expect(audit.rows).toHaveLength(1);
    expect(audit.rows[0]).toMatchObject({ caller: controller.did, command: "restart", service: "hub", result: "ok", reason: null });
    expect(Number.isNaN(Date.parse(audit.rows[0]!.at))).toBe(false);
  });

  it("refuses 7 cases: executor never called, the right reason in the audit row, one identical frame on the wire", async () => {
    const replayNonce = "cd".repeat(16);
    const { controller, host, target, calls, audit } = await setup({ makeNonce: () => replayNonce });
    const replies: string[] = [];
    const stranger = keyPairSigner(generateKeyPair());
    const expected: Array<[string, string]> = [];
    const run = async (label: string, reason: string, answer: Parameters<typeof raw>[2], from = controller.node) => {
      replies.push(await raw(from, target, answer));
      expected.push([label, reason]);
    };

    // 1 wrong key: names the controller's DID, signed by another key
    await run("wrong key", "bad_signature", (c) => ({ ...signAuthProof(stranger, c, new Date(), "restart:hub"), did: controller.did }));
    // 2 replay: a good answer first (accepted), then the same nonce again. The first is the accept, not a refusal.
    const first = await raw(controller.node, target, (c) => signAuthProof(controller.signer, c, new Date(), "restart:hub"));
    expect(JSON.parse(first).type).toBe("ControlDone");
    expect(calls).toEqual(["restart:hub"]);
    await run("replayed nonce", "replay", (c) => signAuthProof(controller.signer, c, new Date(), "restart:hub"));
    // 3 old timestamp, 4 future timestamp (fresh nonces are needed: make the host issue new ones)
    // Same nonce is now burnt, so time checks come first in the order (5 before 6): they report bad_time before the claim.
    await run("old timestamp", "bad_time", (c) => signAuthProof(controller.signer, c, new Date(Date.now() - 10 * 60_000), "restart:hub"));
    await run("future timestamp", "bad_time", (c) => signAuthProof(controller.signer, c, new Date(Date.now() + 10 * 60_000), "restart:hub"));
    // 5 DID not on controlAllow: a real, validly signed proof from a peer that is not listed
    const other = await peer();
    await run("not on controlAllow", "not_allowed", (c) => signAuthProof(other.signer, c, new Date(), "restart:hub"), other.node);
    // 6 wrong target: signed for another host's DID
    await run("wrong target", "bad_signature", (c) => signAuthProof(controller.signer, { ...c, hub: stranger_did(stranger) }, new Date(), "restart:hub"));
    // 7 tampered command: signed restart, sent stop; and unknown command / service
    await run("tampered command", "bad_signature", (c) => ({ ...signAuthProof(controller.signer, c, new Date(), "restart:hub"), action: "stop:hub" }));
    await run("unknown service", "unknown_service", (c) => signAuthProof(controller.signer, c, new Date(), "restart:payroll"));
    await run("unknown command", "malformed", (c) => signAuthProof(controller.signer, c, new Date(), "reboot:hub"));
    // A sign-in proof (no action) is not a command either.
    await run("no action", "malformed", (c) => signAuthProof(controller.signer, c, new Date()));

    expect(host.did).toBe(target.did);
    expect(calls).toEqual(["restart:hub"]); // only the one accepted request ran anything
    const refused = audit.rows.filter((r) => r.result === "refused");
    expect(audit.rows).toHaveLength(refused.length + 1);
    expect(audit.rows.filter((r) => r.result === "ok")).toHaveLength(1);
    expect(new Set(replies)).toEqual(new Set([CONTROL_REFUSAL]));
    expect(replies.every((r) => Buffer.from(r).equals(Buffer.from(CONTROL_REFUSAL)))).toBe(true);
    expect(refused.map((r) => r.reason)).toEqual(expected.map(([, reason]) => reason));
    expect(refused.map((r) => r.caller)).toEqual([controller.did, controller.did, controller.did, controller.did, other.did, controller.did, controller.did, controller.did, controller.did, controller.did]);
    expect(refused[7]).toMatchObject({ command: "restart", service: "payroll" });
  });

  it("a stale clock: a proof dated before the window is refused", async () => {
    const real = Date.now();
    const { controller, target, calls, audit } = await setup({ now: () => new Date(real + 5 * 60_000) });
    await expect(sendControl(controller.node, target, controller.signer, "stop", "hub", { now: () => new Date(real) })).rejects.toMatchObject({ code: "refused" });
    expect(calls).toEqual([]);
    expect(audit.rows.map((r) => r.reason)).toEqual(["bad_time"]);
  });

  it("an empty controlAllow refuses everyone", async () => {
    const { controller, target, calls, audit } = await setup({ allow: "nobody" });
    await expect(sendControl(controller.node, target, controller.signer, "restart", "hub")).rejects.toBeInstanceOf(ControlError);
    expect(calls).toEqual([]);
    expect(audit.rows.map((r) => [r.result, r.reason])).toEqual([["refused", "not_allowed"]]);
  });

  it("an executor that throws is not reported as done: the frame is the refusal and the row says failed", async () => {
    const executor: LifecycleExecutor = { start: async () => {}, stop: async () => {}, restart: async () => { throw new Error("boom"); } };
    const { controller, target, audit } = await setup({ executor });
    await expect(sendControl(controller.node, target, controller.signer, "restart", "hub")).rejects.toMatchObject({ code: "refused" });
    expect(audit.rows.map((r) => [r.result, r.reason])).toEqual([["failed", "executor_error"]]);
  });

  it("the control code has no shell or process import", () => {
    const files = [
      path.resolve(__dirname, "../src/network/control.ts"),
      path.resolve(__dirname, "../src/identity/authProof.ts"),
      path.resolve(__dirname, "../../hub-node/src/controlAudit.ts"),
    ];
    for (const f of files) {
      const src = readFileSync(f, "utf8");
      expect(src, f).not.toMatch(/child_process|\bexecSync\b|\bspawn(Sync)?\s*\(|\bexecFile|\bexec\s*\(|shelljs|execa/);
    }
    // The one module that does start a process uses execFile with shell:false and nothing else.
    const exec = readFileSync(path.resolve(__dirname, "../src/host/serviceExecutor.ts"), "utf8").replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
    expect(exec).toMatch(/shell:\s*false/);
    expect(exec).not.toMatch(/shell:\s*(true|["'])|\bexecSync\b|\bspawn(Sync)?\s*\(|(?<!\.)\bexec\s*\(|shelljs|execa/); // a RegExp's .exec( is fine
    expect(exec.match(/\bexecFile\s*\(/g)).toHaveLength(1);
    expect(readdirSync(path.resolve(__dirname, "../src/network"))).toContain("control.ts");
  });
});

function stranger_did(s: Signer): string {
  return publicKeyToDID(s.publicKey);
}
