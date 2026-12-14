/**
 * Signed start/stop/restart (`/sapps/control/1.0.0`). P2P layer only: no HTTP, no UI, and NO process
 * or shell code. What a command does to a service is the injected `LifecycleExecutor`.
 *
 *   controller                      host (Hub / Seednode)
 *    ‖ opens stream                  ‖ rate and stream caps
 *    ‖ <- AuthChallenge {hub, nonce, at}
 *    ‖ AuthProof + action "restart:hub" (signed) ->   ‖ verifyAuthProof (identity/authProof.ts)
 *    ‖ <- ControlDone                ‖ or the one fixed refusal
 *
 * The command and the service are INSIDE the signed bytes (the proof's `action`), together with the
 * host's DID, the challenge nonce and the times. So a changed command, another target, a replay or an
 * old or future time all fail the same check that guards sign-in. Only DIDs on `allow` may command
 * (empty = nobody). The service must be on a fixed list. Every refusal is the same frame (rule 4);
 * the reason goes only to the audit sink. One audit row per request, accepted or refused.
 */
import { multiaddr } from "@multiformats/multiaddr";
import type { Connection, Stream } from "@libp2p/interface";
import { z } from "zod";
import { AuthChallengeSchema, AuthProofSchema, signAuthProof, verifyAuthProof, type AuthChallenge, type AuthRefusalReason, type NonceClaims } from "../identity/authProof.js";
import { publicKeyToDID, type Signer } from "../identity/did.js";
import { MemoryReplayGuard } from "../messaging/replayGuard.js";
import { requesterFromPeerId } from "../storage/blockPolicy.js";
import { readFrame, writeFrame } from "./b2bTransport.js";
import type { HubNode } from "./node.js";
import { dropStream, parseNodeLimits, peerKey, rateLimiterFor, streamOptions, type NodeLimitsInput } from "./limits.js";

export const SAPPS_CONTROL_PROTOCOL = "/sapps/control/1.0.0";
export const CONTROL_COMMANDS = ["start", "stop", "restart"] as const;
export type ControlCommand = (typeof CONTROL_COMMANDS)[number];
const MAX_FRAME = 1024;
const MAX_SERVICES = 32;
const SERVICE_NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/** What a command does to a service. Injected: this module never starts a process. */
export interface LifecycleExecutor {
  start(service: string): Promise<void>;
  stop(service: string): Promise<void>;
  restart(service: string): Promise<void>;
}

/** Why a request was not carried out. `executor_error`: allowed, but the executor threw. */
export type ControlReason = AuthRefusalReason | "malformed" | "unknown_service" | "executor_error";

export type AuditRow = {
  /** ISO time of the host's clock. */
  at: string;
  /** The DID the Noise handshake proved for the peer; its peer id when that is not a did:key. Never a claimed DID. */
  caller: string;
  /** What the request named. Null when it could not be read. */
  command: string | null;
  service: string | null;
  result: "ok" | "refused" | "failed";
  /** null when ok. */
  reason: ControlReason | null;
};

/** Append-only. One row per request. */
export interface AuditSink {
  append(row: AuditRow): void;
}

/** Rows in memory, for tests. Bounded: the oldest row is dropped past `max`. */
export class MemoryAuditSink implements AuditSink {
  readonly rows: AuditRow[] = [];
  constructor(private readonly max = 10_000) {}
  append(row: AuditRow): void {
    this.rows.push(row);
    if (this.rows.length > this.max) this.rows.shift();
  }
}

export const ControlDoneSchema = z.strictObject({ type: z.literal("ControlDone"), action: z.string().max(100) });
export type ControlDone = z.infer<typeof ControlDoneSchema>;

/** The one frame sent to every caller whose command was not carried out, whatever the reason. */
export const CONTROL_REFUSAL = JSON.stringify({ type: "ControlRefused" });

const randomHex = (bytes: number): string => {
  const b = new Uint8Array(bytes);
  globalThis.crypto.getRandomValues(b);
  return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
};

/** `restart:hub` -> { command, service }, or null when it is not "<start|stop|restart>:<name>". */
function parseAction(action: string | undefined): { command: ControlCommand; service: string } | null {
  const [command, service, ...rest] = (action ?? "").split(":");
  if (rest.length > 0 || !CONTROL_COMMANDS.includes(command as ControlCommand) || !service || !SERVICE_NAME.test(service)) return null;
  return { command: command as ControlCommand, service };
}

// ── Host side ─────────────────────────────────────────────────────────────

export type ControlHandlerOptions = {
  /** DIDs allowed to command. Empty (the default) means nobody. Read on every request. */
  allow?: () => Iterable<string>;
  /** The fixed list of service names a command may name. */
  services: readonly string[];
  executor: LifecycleExecutor;
  audit: AuditSink;
  claims?: NonceClaims;
  now?: () => Date;
  readTimeoutMs?: number;
  onError?: (error: unknown) => void;
  makeNonce?: () => string;
  limits?: NodeLimitsInput;
};

export async function registerControlHandler(node: HubNode, signer: Signer, opts: ControlHandlerOptions): Promise<() => Promise<void>> {
  if (opts.services.length > MAX_SERVICES || !opts.services.every((s) => SERVICE_NAME.test(s))) throw new TypeError("control services must be a short list of plain service names");
  const services = new Set(opts.services);
  const now = opts.now ?? (() => new Date());
  const hostDid = publicKeyToDID(signer.publicKey);
  const claims = opts.claims ?? new MemoryReplayGuard();
  const limits = parseNodeLimits(opts.limits);
  const limiter = rateLimiterFor(limits, "control", () => now().getTime());

  await node.handle(SAPPS_CONTROL_PROTOCOL, async (stream: Stream, connection: Connection) => {
    try {
      // shortcut: a request dropped for rate has no audit row (a flood would fill the log); upgrade to a counter row.
      if (!limiter.allow(peerKey(connection))) return dropStream(stream);
      const provenDid = requesterFromPeerId(connection.remotePeer)?.did;
      const row = (command: string | null, service: string | null, result: AuditRow["result"], reason: ControlReason | null): AuditRow =>
        ({ at: now().toISOString(), caller: provenDid ?? peerKey(connection), command, service, result, reason });
      const audit = (r: AuditRow): void => {
        try { opts.audit.append(r); } catch (error) { opts.onError?.(error); }
      };

      const challenge: AuthChallenge = { type: "AuthChallenge", hub: hostDid, nonce: opts.makeNonce?.() ?? randomHex(16), at: now().toISOString() };
      let raw: unknown;
      try {
        await writeFrame(stream, JSON.stringify(challenge));
        raw = JSON.parse(await readFrame(stream, MAX_FRAME, AbortSignal.timeout(opts.readTimeoutMs ?? 5_000)));
      } catch (error) {
        audit(row(null, null, "refused", "malformed"));
        stream.abort(error instanceof Error ? error : new Error(String(error)));
        return;
      }

      let reply = CONTROL_REFUSAL;
      const proof = AuthProofSchema.safeParse(raw);
      const act = proof.success ? parseAction(proof.data.action) : null;
      if (!proof.success || !act) audit(row(null, null, "refused", "malformed"));
      else if (!services.has(act.service)) audit(row(act.command, act.service, "refused", "unknown_service"));
      else {
        const r = verifyAuthProof(proof.data, {
          verifierDid: hostDid, provenDid, allow: opts.allow?.() ?? [], issued: challenge, claims, now: now(), requireAction: true,
        });
        if (!r.ok) audit(row(act.command, act.service, "refused", r.reason));
        else {
          try {
            await opts.executor[act.command](act.service);
            audit(row(act.command, act.service, "ok", null));
            reply = JSON.stringify({ type: "ControlDone", action: proof.data.action });
          } catch (error) {
            audit(row(act.command, act.service, "failed", "executor_error"));
            opts.onError?.(error);
          }
        }
      }
      try {
        await writeFrame(stream, reply);
      } catch (error) {
        opts.onError?.(error);
      }
    } finally {
      await stream.close().catch(() => {});
    }
  }, { runOnLimitedConnection: true, ...streamOptions(limits.streams.control) }); // a host is reached through a Seednode relay
  return async () => {
    await node.unhandle(SAPPS_CONTROL_PROTOCOL);
  };
}

// ── Controller side ───────────────────────────────────────────────────────

export type ControlErrorCode = "unreachable" | "wrong_peer" | "refused" | "malformed";

export class ControlError extends Error {
  constructor(readonly code: ControlErrorCode, detail: string) {
    super(`ControlError(${code}): ${detail}`);
    this.name = "ControlError";
  }
}

export type ControlTarget = { did: string; addrs: string[] };
export type SendControlOptions = { now?: () => Date; signal?: AbortSignal };

/** Ask one host to run `command` on `service`. Resolves when it did, or throws ControlError (`refused` covers every reason). */
export async function sendControl(node: HubNode, target: ControlTarget, signer: Signer, command: ControlCommand, service: string, opts: SendControlOptions = {}): Promise<ControlDone> {
  const action = `${command}:${service}`;
  if (!target.did.startsWith("did:key:") || target.addrs.length === 0 || !parseAction(action)) throw new ControlError("malformed", "needs a did:key target, an address, a command and a service name");
  const now = opts.now ?? (() => new Date());
  const signal = opts.signal ?? AbortSignal.timeout(5_000);
  let lastError: unknown = null;
  for (const addr of target.addrs) {
    if (signal.aborted) break;
    let stream: Stream;
    try {
      const connection = await node.dial(multiaddr(addr), { signal });
      if (requesterFromPeerId(connection.remotePeer)?.did !== target.did) throw new ControlError("wrong_peer", "the peer at that address is not the requested host");
      stream = await connection.newStream(SAPPS_CONTROL_PROTOCOL, { signal, runOnLimitedConnection: true });
    } catch (error) {
      if (error instanceof ControlError) throw error;
      lastError = error;
      continue;
    }
    try {
      let challenge: AuthChallenge;
      try {
        const c = AuthChallengeSchema.safeParse(JSON.parse(await readFrame(stream, MAX_FRAME, signal)));
        if (!c.success || c.data.hub !== target.did) throw new ControlError("malformed", "the host sent no valid challenge");
        challenge = c.data;
      } catch (error) {
        throw error instanceof ControlError ? error : new ControlError("unreachable", "no readable challenge from the host");
      }
      await writeFrame(stream, JSON.stringify(signAuthProof(signer, challenge, now(), action)));
      let raw: unknown;
      try {
        raw = JSON.parse(await readFrame(stream, MAX_FRAME, signal));
      } catch {
        throw new ControlError("unreachable", "no readable answer from the host");
      }
      const ok = ControlDoneSchema.safeParse(raw);
      if (ok.success && ok.data.action === action) return ok.data;
      if (typeof raw === "object" && raw !== null && (raw as { type?: unknown }).type === "ControlRefused") throw new ControlError("refused", "the host did not carry out the command");
      throw new ControlError("malformed", "the answer is not a control result");
    } catch (error) {
      stream.abort(error instanceof Error ? error : new Error(String(error)));
      throw error instanceof ControlError ? error : new ControlError("unreachable", error instanceof Error ? error.message : String(error));
    } finally {
      await stream.close().catch(() => {});
    }
  }
  throw new ControlError("unreachable", `could not reach the host${lastError instanceof Error ? ` (${lastError.message})` : ""}`);
}
