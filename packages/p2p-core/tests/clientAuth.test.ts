// DID sign-in over real libp2p streams: one accept, and the ways the Hub refuses.
import { describe, it, expect, afterEach } from "vitest";
import { createEventBus } from "../src/messaging/bus.js";
import { MemoryReplayGuard } from "../src/messaging/replayGuard.js";
import type { P2PCoreConfig } from "../src/config.js";
import { createNode, startNode, stopNode, type HubNode } from "../src/network/node.js";
import { readFrame, writeFrame } from "../src/network/b2bTransport.js";
import { AUTH_REFUSAL, AuthError, AuthSessions, registerAuthHandler, SAPPS_AUTH_PROTOCOL, signIn } from "../src/network/clientAuth.js";
import { AuthChallengeSchema, signAuthProof, verifyAuthProof, type AuthRefusalReason } from "../src/identity/authProof.js";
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

async function setup(opts: { allowClient?: boolean; now?: () => Date; makeNonce?: () => string } = {}) {
  const client = await peer();
  const hub = await peer();
  const sessions = new AuthSessions();
  const reasons: string[] = [];
  stops.push(await registerAuthHandler(hub.node, hub.signer, {
    allow: () => (opts.allowClient === false ? [] : [client.did]), sessions, claims: new MemoryReplayGuard(),
    onRefused: (r) => reasons.push(r), ...(opts.now ? { now: opts.now } : {}), ...(opts.makeNonce ? { makeNonce: opts.makeNonce } : {}),
  }));
  return { client, hub, sessions, reasons, target: { did: hub.did, addrs: hub.addrs } };
}

/** Open an auth stream by hand: read the challenge, let `answer` build the reply frame, return what the Hub said. */
async function raw(from: HubNode, hub: { addrs: string[] }, answer: (c: ReturnType<typeof AuthChallengeSchema.parse>) => unknown): Promise<string> {
  const { multiaddr } = await import("@multiformats/multiaddr");
  const conn = await from.dial(multiaddr(hub.addrs[0]!));
  const stream = await conn.newStream(SAPPS_AUTH_PROTOCOL);
  const signal = AbortSignal.timeout(5_000);
  const challenge = AuthChallengeSchema.parse(JSON.parse(await readFrame(stream, 1024, signal)));
  await writeFrame(stream, JSON.stringify(answer(challenge)));
  const reply = await readFrame(stream, 1024, signal);
  await stream.close().catch(() => {});
  return reply;
}
const code = (p: Promise<unknown>) => p.then(() => "ok", (e) => (e instanceof AuthError ? e.code : `other:${String(e)}`));

describe("DID sign-in", () => {
  it("accepts: an allowed DID signs in and gets a token bound to its own DID", async () => {
    const { client, sessions, target, reasons } = await setup();
    const r = await signIn(client.node, target, client.signer);
    expect(r.token).toMatch(/^[0-9a-f]{64}$/);
    expect(sessions.check(r.token, client.did)).toBe(true);
    expect(sessions.check(r.token, (await peer()).did)).toBe(false); // bound to that peer
    expect(reasons).toEqual([]);
  });

  it("refuses a wrong key: the proof names a DID but another key signed it", async () => {
    const { client, sessions, target, reasons } = await setup();
    const thief = keyPairSigner(generateKeyPair());
    const reply = await raw(client.node, target, (c) => ({ ...signAuthProof(thief, c), did: client.did }));
    expect(reply).toBe(AUTH_REFUSAL);
    expect(reasons).toEqual(["bad_signature"]);
    expect(sessions.check("00".repeat(32), client.did)).toBe(false);
  });

  it("refuses a replayed challenge answer (nonce already used)", async () => {
    // The Hub issues the same nonce twice, so a copy of an accepted answer reaches the replay guard.
    const { client, target, reasons } = await setup({ makeNonce: () => "ab".repeat(16) });
    const first = await raw(client.node, target, (c) => signAuthProof(client.signer, c));
    expect(JSON.parse(first).type).toBe("AuthAccepted");
    const second = await raw(client.node, target, (c) => signAuthProof(client.signer, c));
    expect(second).toBe(AUTH_REFUSAL);
    expect(reasons).toEqual(["replay"]);
  });

  it("refuses a recorded answer sent on a new stream (it answers an old challenge)", async () => {
    const { client, target, reasons } = await setup();
    let recorded: unknown = null;
    const first = await raw(client.node, target, (c) => (recorded = signAuthProof(client.signer, c)));
    expect(JSON.parse(first).type).toBe("AuthAccepted");
    expect(await raw(client.node, target, () => recorded)).toBe(AUTH_REFUSAL);
    expect(reasons).toEqual(["wrong_challenge"]);
  });

  it("refuses an old timestamp, and one too far ahead", async () => {
    const { client, target, reasons } = await setup();
    const old = await raw(client.node, target, (c) => signAuthProof(client.signer, c, new Date(Date.now() - 120_000)));
    const ahead = await raw(client.node, target, (c) => signAuthProof(client.signer, c, new Date(Date.now() + 120_000)));
    expect([old, ahead]).toEqual([AUTH_REFUSAL, AUTH_REFUSAL]);
    expect(reasons).toEqual(["bad_time", "bad_time"]);
  });

  it("refuses a signed lifecycle command used as a sign-in", async () => {
    const { client, target, reasons } = await setup();
    const reply = await raw(client.node, target, (c) => signAuthProof(client.signer, c, new Date(), "restart:hub"));
    expect(reply).toBe(AUTH_REFUSAL);
    expect(reasons).toEqual(["wrong_action"]);
  });

  it("refuses a DID that is not on the allow list, with the same frame", async () => {
    const { client, target, reasons } = await setup({ allowClient: false });
    expect(await code(signIn(client.node, target, client.signer))).toBe("refused");
    expect(reasons).toEqual(["not_allowed"]);
  });

  it("refuses a claimed DID that is not the Noise-proven peer", async () => {
    const { client, target, reasons } = await setup();
    const other = keyPairSigner(generateKeyPair()); // valid signature, but this connection is `client`
    const reply = await raw(client.node, target, (c) => signAuthProof(other, c));
    expect(reply).toBe(AUTH_REFUSAL);
    expect(reasons).toEqual(["wrong_peer"]);
  });

  it("gives every refusal the same bytes", async () => {
    const { client, target } = await setup();
    const thief = keyPairSigner(generateKeyPair());
    const frames = [
      await raw(client.node, target, (c) => ({ ...signAuthProof(thief, c), did: client.did })),
      await raw(client.node, target, (c) => signAuthProof(client.signer, c, new Date(0))),
      await raw(client.node, target, () => ({ junk: true })),
    ];
    expect(new Set(frames)).toEqual(new Set([AUTH_REFUSAL]));
  });

  it("refuses a Hub that is not the one asked for (client side)", async () => {
    const { client, target } = await setup();
    const wrong = { did: publicKeyToDID(generateKeyPair().publicKey), addrs: target.addrs };
    expect(await code(signIn(client.node, wrong, client.signer))).toBe("wrong_peer");
  });
});

describe("verifyAuthProof (shared check)", () => {
  const hub = keyPairSigner(generateKeyPair());
  const user = keyPairSigner(generateKeyPair());
  const hubDid = publicKeyToDID(hub.publicKey);
  const userDid = publicKeyToDID(user.publicKey);
  const now = new Date();
  const issued = { nonce: "cd".repeat(16), at: now.toISOString() };
  const challenge = { type: "AuthChallenge" as const, hub: hubDid, ...issued };
  const run = (over: Partial<Parameters<typeof verifyAuthProof>[1]> = {}, signer = user, at = now): AuthRefusalReason | "ok" => {
    const r = verifyAuthProof(signAuthProof(signer, challenge, at), { verifierDid: hubDid, provenDid: userDid, allow: [userDid], issued, claims: new MemoryReplayGuard(), now, ...over });
    return r.ok ? "ok" : r.reason;
  };

  it("accepts once and refuses the same proof again", () => {
    const claims = new MemoryReplayGuard();
    expect(run({ claims })).toBe("ok");
    expect(run({ claims })).toBe("replay");
  });

  it("does not use up a nonce on a refusal that comes before the claim", () => {
    const claims = new MemoryReplayGuard();
    expect(run({ claims, allow: [] })).toBe("not_allowed");
    expect(run({ claims })).toBe("ok");
  });

  it("refuses a proof meant for another Hub", () => {
    const other = publicKeyToDID(generateKeyPair().publicKey);
    expect(run({ verifierDid: other })).toBe("bad_signature");
  });
});
