/**
 * Sign in to a Hub with a DID (`/sapps/auth/1.0.0`). P2P layer only: no HTTP, no UI.
 *
 *   client                          Hub
 *    ‖ opens stream                  ‖ rate and stream caps
 *    ‖ <- AuthChallenge {hub, nonce, at}   (fresh random nonce)
 *    ‖ AuthProof (signed) ->         ‖ verifyAuthProof (identity/authProof.ts)
 *    ‖ <- AuthAccepted {token}       ‖ or the one fixed refusal
 *
 * The Hub lets in only DIDs on its local allow list (empty by default: nobody). Every failure, whatever
 * the cause, gets the same fixed frame (rule 4). The token is random, short-lived and bound to the
 * proven peer DID: `AuthSessions.check(token, did)` is false for any other DID. Nothing is stored on
 * the client side by this module.
 */
import { multiaddr } from "@multiformats/multiaddr";
import type { Connection, Stream } from "@libp2p/interface";
import { z } from "zod";
import { AuthChallengeSchema, AuthProofSchema, signAuthProof, type AuthChallenge, type AuthRefusalReason, type NonceClaims, verifyAuthProof } from "../identity/authProof.js";
import { didOfPeerId, publicKeyToDID, type Signer } from "../identity/did.js";
import { MemoryReplayGuard } from "../messaging/replayGuard.js";
import { readFrame, writeFrame } from "./frames.js";
import type { HubNode } from "./node.js";
import { dropStream, parseNodeLimits, peerKey, rateLimiterFor, streamOptions, type NodeLimitsInput } from "./limits.js";

export const SAPPS_AUTH_PROTOCOL = "/sapps/auth/1.0.0";
/** How long a token stays valid. */
export const AUTH_TOKEN_TTL_MS = 5 * 60_000;
const MAX_FRAME = 1024;
const MAX_TOKENS = 1_000;

const token = z.string().regex(/^[0-9a-f]{64}$/);
export const AuthAcceptedSchema = z.strictObject({ type: z.literal("AuthAccepted"), token, expiresAt: z.iso.datetime() });
export type AuthAccepted = z.infer<typeof AuthAcceptedSchema>;

/** The one frame sent to every caller who is not let in, whatever the reason. */
export const AUTH_REFUSAL = JSON.stringify({ type: "AuthRefused" });

const randomHex = (bytes: number): string => {
  const b = new Uint8Array(bytes);
  globalThis.crypto.getRandomValues(b);
  return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
};

/** Tokens a Hub has handed out. Each is bound to one DID, expires, and the table is bounded. */
export class AuthSessions {
  private readonly tokens = new Map<string, { did: string; expiresAt: number }>();
  constructor(private readonly now: () => number = Date.now, private readonly ttlMs = AUTH_TOKEN_TTL_MS) {}

  issue(did: string): AuthAccepted {
    const t = this.now();
    for (const [k, v] of this.tokens) if (v.expiresAt <= t) this.tokens.delete(k);
    // shortcut: when full, the oldest token is dropped; upgrade to per-DID caps if sign-in volume grows.
    if (this.tokens.size >= MAX_TOKENS) this.tokens.delete(this.tokens.keys().next().value!);
    const value = randomHex(32);
    this.tokens.set(value, { did, expiresAt: t + this.ttlMs });
    return { type: "AuthAccepted", token: value, expiresAt: new Date(t + this.ttlMs).toISOString() };
  }

  /** True only when the token exists, has not expired and was issued to exactly this DID. */
  check(value: string, did: string): boolean {
    const s = this.tokens.get(value);
    return !!s && s.expiresAt > this.now() && s.did === did;
  }
}

// ── Hub side ──────────────────────────────────────────────────────────────

export type AuthHandlerOptions = {
  /** DIDs allowed in. Empty (the default) means nobody. Read on every request. */
  allow?: () => Iterable<string>;
  sessions: AuthSessions;
  /** Remembers used nonces. Default: in memory. A Hub passes its persistent guard. */
  claims?: NonceClaims;
  now?: () => Date;
  readTimeoutMs?: number;
  onError?: (error: unknown) => void;
  /** Why a sign-in failed. For logs and tests only; never sent to the caller. */
  onRefused?: (reason: AuthRefusalReason | "malformed") => void;
  /** Tests may inject a nonce. */
  makeNonce?: () => string;
  limits?: NodeLimitsInput;
};

export async function registerAuthHandler(node: HubNode, signer: Signer, opts: AuthHandlerOptions): Promise<() => Promise<void>> {
  const now = opts.now ?? (() => new Date());
  const hubDid = publicKeyToDID(signer.publicKey);
  const claims = opts.claims ?? new MemoryReplayGuard();
  const limits = parseNodeLimits(opts.limits);
  const limiter = rateLimiterFor(limits, "auth", () => now().getTime());

  await node.handle(SAPPS_AUTH_PROTOCOL, async (stream: Stream, connection: Connection) => {
    try {
      if (!limiter.allow(peerKey(connection))) return dropStream(stream);
      const challenge: AuthChallenge = { type: "AuthChallenge", hub: hubDid, nonce: opts.makeNonce?.() ?? randomHex(16), at: now().toISOString() };
      let raw: unknown;
      try {
        await writeFrame(stream, JSON.stringify(challenge));
        raw = JSON.parse(await readFrame(stream, MAX_FRAME, AbortSignal.timeout(opts.readTimeoutMs ?? 5_000)));
      } catch (error) {
        stream.abort(error instanceof Error ? error : new Error(String(error)));
        return;
      }
      const proof = AuthProofSchema.safeParse(raw);
      let reply = AUTH_REFUSAL;
      if (!proof.success) opts.onRefused?.("malformed");
      else {
        const r = verifyAuthProof(proof.data, {
          verifierDid: hubDid, provenDid: didOfPeerId(connection.remotePeer) ?? undefined, allow: opts.allow?.() ?? [],
          issued: challenge, claims, now: now(),
        });
        if (r.ok) reply = JSON.stringify(opts.sessions.issue(r.did));
        else opts.onRefused?.(r.reason);
      }
      try {
        await writeFrame(stream, reply);
      } catch (error) {
        opts.onError?.(error);
      }
    } finally {
      await stream.close().catch(() => {});
    }
  }, { runOnLimitedConnection: true, ...streamOptions(limits.streams.auth) }); // clients arrive through the Seednode relay; its data and time limits still apply
  return async () => {
    await node.unhandle(SAPPS_AUTH_PROTOCOL);
  };
}

// ── Client side ───────────────────────────────────────────────────────────

export type AuthErrorCode = "unreachable" | "wrong_peer" | "refused" | "malformed";

export class AuthError extends Error {
  constructor(readonly code: AuthErrorCode, detail: string) {
    super(`AuthError(${code}): ${detail}`);
    this.name = "AuthError";
  }
}

export type HubTarget = { did: string; addrs: string[] };
export type SignInOptions = { now?: () => Date; signal?: AbortSignal };

/** Sign in to one Hub. Resolves with the token, or throws AuthError. `refused` covers every reason the Hub says no. */
export async function signIn(node: HubNode, hub: HubTarget, signer: Signer, opts: SignInOptions = {}): Promise<AuthAccepted> {
  if (!hub.did.startsWith("did:key:") || hub.addrs.length === 0) throw new AuthError("malformed", "a Hub target needs a did:key DID and at least one address");
  const now = opts.now ?? (() => new Date());
  const signal = opts.signal ?? AbortSignal.timeout(5_000);
  let lastError: unknown = null;
  for (const addr of hub.addrs) {
    if (signal.aborted) break;
    let stream: Stream;
    try {
      const connection = await node.dial(multiaddr(addr), { signal });
      // The Noise handshake proved who answered; it must be the Hub we meant.
      if (didOfPeerId(connection.remotePeer) !== hub.did) throw new AuthError("wrong_peer", "the peer at that address is not the requested Hub");
      stream = await connection.newStream(SAPPS_AUTH_PROTOCOL, { signal, runOnLimitedConnection: true });
    } catch (error) {
      if (error instanceof AuthError) throw error;
      lastError = error;
      continue;
    }
    try {
      let challenge: AuthChallenge;
      try {
        const c = AuthChallengeSchema.safeParse(JSON.parse(await readFrame(stream, MAX_FRAME, signal)));
        if (!c.success || c.data.hub !== hub.did) throw new AuthError("malformed", "the Hub sent no valid challenge");
        challenge = c.data;
      } catch (error) {
        throw error instanceof AuthError ? error : new AuthError("unreachable", "no readable challenge from the Hub");
      }
      await writeFrame(stream, JSON.stringify(signAuthProof(signer, challenge, now())));
      let raw: unknown;
      try {
        raw = JSON.parse(await readFrame(stream, MAX_FRAME, signal));
      } catch {
        throw new AuthError("unreachable", "no readable answer from the Hub");
      }
      const ok = AuthAcceptedSchema.safeParse(raw);
      if (ok.success) return ok.data;
      if (typeof raw === "object" && raw !== null && (raw as { type?: unknown }).type === "AuthRefused") throw new AuthError("refused", "the Hub did not let this DID in");
      throw new AuthError("malformed", "the answer is not a sign-in result");
    } catch (error) {
      stream.abort(error instanceof Error ? error : new Error(String(error)));
      throw error instanceof AuthError ? error : new AuthError("unreachable", error instanceof Error ? error.message : String(error));
    } finally {
      await stream.close().catch(() => {});
    }
  }
  throw new AuthError("unreachable", `could not reach the Hub${lastError instanceof Error ? ` (${lastError.message})` : ""}`);
}
