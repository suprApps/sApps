/**
 * A signed answer to a challenge: proof that the caller holds the key for a did:key.
 *
 * Shared by the DID sign-in (network/clientAuth.ts) and the signed start/stop/restart check
 * (network/control.ts); the command rides in the signed `action` field. One function, `verifyAuthProof`, applies every rule in a fixed order and returns the
 * first reason it fails. The reason is for logs and tests; a handler must show the caller ONE fixed
 * refusal whatever the reason (PRINCIPLES rule 4).
 *
 * The checks, in order:
 *   1. the signature is valid for the DID the proof claims;
 *   2. that DID is the peer the Noise handshake proved (rule 1);
 *   3. that DID is on the local allow list (empty = nobody);
 *   4. the proof answers the challenge this verifier issued (same nonce, same time, this verifier's DID);
 *   5. the proof time is inside the window around the verifier's clock;
 *   6. the nonce was not used before. Claimed LAST, only after 1-5 pass (rule 2), so a forged or
 *      off-list proof cannot burn a nonce.
 */
import { z } from "zod";
import { publicKeyToDID, signDetachedWith, verifyDetached, type Signer } from "./did.js";

export const AUTH_PROOF_DOMAIN = "sapps.auth-proof.v1";
/** A proof older than this is refused. */
export const AUTH_MAX_AGE_MS = 60_000;
/** A proof dated further ahead than this is refused (same 30 s as B2B messages). */
export const AUTH_MAX_FUTURE_MS = 30_000;

const did = z.string().startsWith("did:key:").max(200);
const nonce = z.string().regex(/^[0-9a-f]{32}$/);

/** What the verifier sends first. */
export const AuthChallengeSchema = z.strictObject({ type: z.literal("AuthChallenge"), hub: did, nonce, at: z.iso.datetime() });
export type AuthChallenge = z.infer<typeof AuthChallengeSchema>;

/** What the caller sends back. `at` is the caller's clock; `challengeAt` repeats the challenge time. */
export const AuthProofSchema = z.strictObject({
  type: z.literal("AuthProof"),
  did,
  nonce,
  challengeAt: z.iso.datetime(),
  at: z.iso.datetime(),
  /** Only on a signed lifecycle command: "<command>:<service>". It is inside the signed bytes. */
  action: z.string().regex(/^[a-z]{1,16}:[a-z0-9][a-z0-9._-]{0,63}$/).optional(),
  signature: z.string().regex(/^[0-9a-f]{128}$/),
});
export type AuthProof = z.infer<typeof AuthProofSchema>;

/** The exact text that is signed: challenge nonce, caller DID, verifier DID, times. */
export const authSigningInput = (p: Omit<AuthProof, "signature">, verifierDid: string): string =>
  JSON.stringify(p.action === undefined ? [p.type, p.nonce, p.challengeAt, p.did, verifierDid, p.at] : [p.type, p.nonce, p.challengeAt, p.did, verifierDid, p.at, p.action]);

/** Sign an answer to `challenge` with the caller's own key. */
export function signAuthProof(signer: Signer, challenge: AuthChallenge, at: Date = new Date(), action?: string): AuthProof {
  const unsigned = { type: "AuthProof" as const, did: publicKeyToDID(signer.publicKey), nonce: challenge.nonce, challengeAt: challenge.at, at: at.toISOString(), ...(action !== undefined ? { action } : {}) };
  return { ...unsigned, signature: signDetachedWith(signer, AUTH_PROOF_DOMAIN, authSigningInput(unsigned, challenge.hub)) };
}

export type AuthRefusalReason = "bad_signature" | "wrong_peer" | "not_allowed" | "wrong_challenge" | "bad_time" | "replay" | "wrong_action";

/** Anything with an atomic "first use wins" claim, e.g. SqliteReplayGuard. */
export type NonceClaims = { claim(scope: string, id: string): boolean };

export type VerifyAuthContext = {
  /** The verifier's own DID. */
  verifierDid: string;
  /** The DID the Noise handshake proved for the peer on this connection. */
  provenDid: string | undefined;
  /** DIDs allowed in. Empty = nobody. */
  allow: Iterable<string>;
  /** The challenge this verifier issued for this exchange. */
  issued: { nonce: string; at: string };
  claims: NonceClaims;
  now: Date;
  maxAgeMs?: number;
  maxFutureMs?: number;
  /** true: the proof must carry a signed `action` (lifecycle command). false/absent: it must carry none, so a sign-in proof is never a command and the reverse. */
  requireAction?: boolean;
};

export type VerifyAuthResult = { ok: true; did: string } | { ok: false; reason: AuthRefusalReason };

export function verifyAuthProof(proof: AuthProof, ctx: VerifyAuthContext): VerifyAuthResult {
  const { signature, ...unsigned } = proof;
  if (!verifyDetached(AUTH_PROOF_DOMAIN, proof.did, authSigningInput(unsigned, ctx.verifierDid), signature)) return { ok: false, reason: "bad_signature" };
  if (ctx.provenDid !== proof.did) return { ok: false, reason: "wrong_peer" };
  if ((proof.action !== undefined) !== (ctx.requireAction === true)) return { ok: false, reason: "wrong_action" };
  if (![...ctx.allow].includes(proof.did)) return { ok: false, reason: "not_allowed" };
  if (proof.nonce !== ctx.issued.nonce || proof.challengeAt !== ctx.issued.at) return { ok: false, reason: "wrong_challenge" };
  const skew = Date.parse(proof.at) - ctx.now.getTime();
  if (skew > (ctx.maxFutureMs ?? AUTH_MAX_FUTURE_MS) || -skew > (ctx.maxAgeMs ?? AUTH_MAX_AGE_MS)) return { ok: false, reason: "bad_time" };
  if (!ctx.claims.claim(proof.did, `auth:${proof.nonce}`)) return { ok: false, reason: "replay" };
  return { ok: true, did: proof.did };
}
