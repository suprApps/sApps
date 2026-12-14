/**
 * Pull-based, signed health report (`/sapps/status/1.0.0`). Read-only: the asker can change nothing.
 *
 *   asker                         node (Hub or Seednode)
 *    │ StatusRequest {nonce}       │ checks: rate, asker DID (Noise-proven) is on the allowlist
 *    ├────────────────────────────►│
 *    │ StatusReport (signed)       │ or the one fixed refusal
 *    │◄────────────────────────────┤
 *    │ checks: peer reached = peer asked for, schema, signature, nonce, time
 *
 * The node never calls out for this and never depends on whoever asks. The allowlist is local
 * config and empty by default: nobody gets a report. An asker off the list, a bad request and a
 * node with nothing to say all get the same fixed frame (rule 4: no probing). One frame each way
 * (see b2bTransport.ts). A report carries no payloads, no user data and no addresses.
 */
import { multiaddr } from "@multiformats/multiaddr";
import type { Connection, Stream } from "@libp2p/interface";
import { z } from "zod";
import { publicKeyToDID, signDetachedWith, verifyDetached, type Signer } from "../identity/did.js";
import { requesterFromPeerId } from "../storage/blockPolicy.js";
import { readFrame, writeFrame } from "./b2bTransport.js";
import type { HubNode } from "./node.js";
import { dropStream, parseNodeLimits, peerKey, rateLimiterFor, streamOptions, type NodeLimitsInput } from "./limits.js";

export const SAPPS_STATUS_PROTOCOL = "/sapps/status/1.0.0";
export const STATUS_REPORT_DOMAIN = "sapps.status-report.v1";
/** A report whose time is further than this from the reader's clock is refused. */
export const STATUS_MAX_SKEW_MS = 60_000;
/** A report must stay under this many bytes. */
export const STATUS_MAX_REPORT_BYTES = 2 * 1024;
const MAX_REQUEST_FRAME = 512;

const did = z.string().startsWith("did:key:").max(200);
const nonce = z.string().regex(/^[0-9a-f]{32}$/);

export const StatusRequestSchema = z.strictObject({ type: z.literal("StatusRequest"), nonce });
export type StatusRequest = z.infer<typeof StatusRequestSchema>;

export const StatusReportSchema = z.strictObject({
  type: z.literal("StatusReport"),
  did,
  role: z.enum(["hub", "seednode", "hostd"]),
  mode: z.enum(["online", "island"]),
  peers: z.number().int().min(0).max(1_000_000),
  /** Outbound queue size, or null when the node has no queue (a Seednode) or does not know. */
  queue: z.number().int().min(0).max(100_000_000).nullable(),
  uptimeSec: z.number().int().min(0).max(1e10),
  version: z.string().min(1).max(32),
  at: z.iso.datetime(),
  nonce,
  signature: z.string().regex(/^[0-9a-f]{128}$/),
});
export type StatusReport = z.infer<typeof StatusReportSchema>;

/** The one frame sent to every asker who gets no report, whatever the reason. */
export const STATUS_REFUSAL = JSON.stringify({ type: "StatusRefused" });

export const statusSigningInput = (r: Omit<StatusReport, "signature">): string =>
  JSON.stringify([r.type, r.did, r.role, r.mode, r.peers, r.queue, r.uptimeSec, r.version, r.at, r.nonce]);

export function signStatusReport(signer: Signer, r: Omit<StatusReport, "type" | "did" | "signature">): StatusReport {
  const unsigned = { type: "StatusReport" as const, did: publicKeyToDID(signer.publicKey), ...r };
  return { ...unsigned, signature: signDetachedWith(signer, STATUS_REPORT_DOMAIN, statusSigningInput(unsigned)) };
}

export type StatusErrorCode = "unreachable" | "wrong_peer" | "refused" | "malformed" | "bad_signature" | "nonce_mismatch" | "stale";

export class StatusError extends Error {
  constructor(readonly code: StatusErrorCode, detail: string) {
    super(`StatusError(${code}): ${detail}`);
    this.name = "StatusError";
  }
}

// ── Node side ────────────────────────────────────────────────────────────────

/** What the node says about itself right now. Called once per accepted request. */
export type StatusInfo = () => { mode: "online" | "island"; queue?: number | null };

export type StatusHandlerOptions = {
  role: "hub" | "seednode" | "hostd";
  version: string;
  info: StatusInfo;
  /** DIDs allowed to ask. Empty (the default) means nobody. Read on every request, so it may change. */
  allow?: () => Iterable<string>;
  now?: () => Date;
  readTimeoutMs?: number;
  onError?: (error: unknown) => void;
  /** Stream and per-peer rate caps (limits.ts). */
  limits?: NodeLimitsInput;
};

/** Answer status streams on a node. Returns a function that stops it. */
export async function registerStatusHandler(node: HubNode, signer: Signer, opts: StatusHandlerOptions): Promise<() => Promise<void>> {
  const now = opts.now ?? (() => new Date());
  const startedAt = now().getTime();
  const limits = parseNodeLimits(opts.limits);
  const limiter = rateLimiterFor(limits, "status", () => now().getTime());
  const refuse = async (stream: Stream) => {
    try {
      await writeFrame(stream, STATUS_REFUSAL);
    } catch (error) {
      opts.onError?.(error);
    }
  };

  await node.handle(SAPPS_STATUS_PROTOCOL, async (stream: Stream, connection: Connection) => {
    try {
      if (!limiter.allow(peerKey(connection))) return dropStream(stream);
      let raw: unknown;
      try {
        raw = JSON.parse(await readFrame(stream, MAX_REQUEST_FRAME, AbortSignal.timeout(opts.readTimeoutMs ?? 5_000)));
      } catch (error) {
        stream.abort(error instanceof Error ? error : new Error(String(error)));
        return;
      }
      const asker = requesterFromPeerId(connection.remotePeer)?.did;
      const req = StatusRequestSchema.safeParse(raw);
      if (!asker || !req.success || ![...(opts.allow?.() ?? [])].includes(asker)) return await refuse(stream);
      let report: StatusReport;
      try {
        const info = opts.info();
        report = signStatusReport(signer, {
          role: opts.role,
          mode: info.mode,
          peers: new Set(node.getConnections().map((c) => c.remotePeer.toString())).size,
          queue: info.queue ?? null,
          uptimeSec: Math.max(0, Math.floor((now().getTime() - startedAt) / 1000)),
          version: opts.version,
          at: now().toISOString(),
          nonce: req.data.nonce,
        });
      } catch (error) {
        opts.onError?.(error);
        return await refuse(stream);
      }
      const text = JSON.stringify(report);
      if (text.length > STATUS_MAX_REPORT_BYTES) return await refuse(stream);
      await writeFrame(stream, text);
    } finally {
      await stream.close().catch(() => {});
    }
  }, { runOnLimitedConnection: true, ...streamOptions(limits.streams.status) }); // reached through a Seednode relay
  return async () => {
    await node.unhandle(SAPPS_STATUS_PROTOCOL);
  };
}

// ── Asker side ───────────────────────────────────────────────────────────────

export type StatusTarget = {
  /** The only node whose report is accepted. */
  did: string;
  /** Where to dial it, e.g. "/ip4/203.0.113.9/tcp/4001/p2p/12D3Koo...". Tried in order. */
  addrs: string[];
};

export type FetchStatusOptions = {
  now?: () => Date;
  signal?: AbortSignal;
  maxSkewMs?: number;
  /** 16 random bytes as 32 hex chars. Tests may inject one. */
  makeNonce?: () => string;
};

const randomNonce = (): string => {
  const b = new Uint8Array(16);
  globalThis.crypto.getRandomValues(b);
  return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
};

/** Fetch one signed report from one node. Throws StatusError; resolves only on a report that checks out. */
export async function fetchStatus(node: HubNode, target: StatusTarget, opts: FetchStatusOptions = {}): Promise<StatusReport> {
  if (!target.did.startsWith("did:key:") || target.addrs.length === 0) throw new StatusError("malformed", "a target needs a did:key DID and at least one address");
  const now = opts.now ?? (() => new Date());
  const signal = opts.signal ?? AbortSignal.timeout(5_000);
  const sent = opts.makeNonce?.() ?? randomNonce();
  let lastError: unknown = null;
  for (const addr of target.addrs) {
    if (signal.aborted) break;
    let stream: Stream;
    try {
      const connection = await node.dial(multiaddr(addr), { signal });
      // The Noise handshake proved who answered; it must be the node we asked for.
      if (requesterFromPeerId(connection.remotePeer)?.did !== target.did) throw new StatusError("wrong_peer", "the peer at that address is not the requested node");
      stream = await connection.newStream(SAPPS_STATUS_PROTOCOL, { signal, runOnLimitedConnection: true });
    } catch (error) {
      if (error instanceof StatusError) throw error;
      lastError = error;
      continue;
    }
    try {
      await writeFrame(stream, JSON.stringify({ type: "StatusRequest", nonce: sent } satisfies StatusRequest));
      let raw: unknown;
      try {
        raw = JSON.parse(await readFrame(stream, STATUS_MAX_REPORT_BYTES + 256, signal));
      } catch {
        throw new StatusError("unreachable", "no readable answer from the node");
      }
      if (typeof raw === "object" && raw !== null && (raw as { type?: unknown }).type === "StatusRefused") throw new StatusError("refused", "the node gave no report");
      const parsed = StatusReportSchema.safeParse(raw);
      if (!parsed.success) throw new StatusError("malformed", "the answer is not a status report");
      const r = parsed.data;
      const { signature, ...unsigned } = r;
      if (r.did !== target.did || !verifyDetached(STATUS_REPORT_DOMAIN, target.did, statusSigningInput(unsigned), signature)) throw new StatusError("bad_signature", "the report is not signed by the requested node");
      if (r.nonce !== sent) throw new StatusError("nonce_mismatch", "the report answers another request");
      if (Math.abs(now().getTime() - Date.parse(r.at)) > (opts.maxSkewMs ?? STATUS_MAX_SKEW_MS)) throw new StatusError("stale", "the report time is too far from this clock");
      return r;
    } catch (error) {
      stream.abort(error instanceof Error ? error : new Error(String(error)));
      throw error instanceof StatusError ? error : new StatusError("unreachable", error instanceof Error ? error.message : String(error));
    } finally {
      await stream.close().catch(() => {});
    }
  }
  throw new StatusError("unreachable", `could not reach the node${lastError instanceof Error ? ` (${lastError.message})` : ""}`);
}
