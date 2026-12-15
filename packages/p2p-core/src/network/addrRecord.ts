/**
 * Signed address records and the Seednode directory (`/sapps/addr/1.0.0`). This is what lets a connection code
 * (connectionCode.ts) hold only the Seednode's key.
 *
 *   Seednode  --AddrPut {record}-->  directory peers (other Seednodes; each also keeps its own record)
 *   Hub       --AddrGet {did}----->  any directory peer  -->  {record} or {AddrNone}
 *
 * A record is the Seednode's peer id and current public addresses, a sequence number, an issue time and an
 * expiry, signed with the Seednode's own key. A directory peer cannot forge or change one. It can only keep,
 * serve, or forget it, and a Hub checks everything itself (`verifyAddrRecord`). A Hub refuses:
 *   - a forged or changed record (signature),         - an expired record, or one issued in the future,
 *   - a record for another key than the code's,       - an older sequence number than one already seen (replay),
 *   - any address that is not a public DNS name (an IP, localhost, a private name), or has another peer id.
 *
 * ADR-003 picks several independent Seednodes with no replicated state. This adds no replication: every Seednode
 * publishes its own record to the directory peers in its config, and a Hub asks the directory peers it knows
 * (its own `directoryPeers` and its Seednodes). One dead directory peer is skipped. See ADR-003, "Addendum: directory".
 *
 * Limits on a directory peer, on by default (limits.ts): a request is at most 3 KiB, one record per DID, a record
 * lives at most 7 days, per-peer request rate, stream caps, and at most `maxDirectoryRecords` records. When the table
 * is full a new DID is refused (an update of a stored record is still taken). Records are kept in memory only:
 * a restarted directory peer forgets them until each Seednode publishes again (it does, on a timer and on reconnect).
 */
import { multiaddr } from "@multiformats/multiaddr";
import type { Connection, Stream } from "@libp2p/interface";
import { z } from "zod";
import { isDidKey, signDetachedWith, verifyDetached, type Signer, publicKeyToDID } from "../identity/did.js";
import { readFrame, writeFrame } from "./b2bTransport.js";
import { dropStream, parseNodeLimits, peerKey, rateLimiterFor, streamOptions, type NodeLimitsInput } from "./limits.js";
import { peerIdFromDid } from "./nat.js";
import type { HubNode } from "./node.js";

export const SAPPS_ADDR_PROTOCOL = "/sapps/addr/1.0.0";
export const ADDR_RECORD_DOMAIN = "sapps.addr-record.v1";
/** A record may be issued at most this far ahead of the reader's clock. */
export const ADDR_MAX_SKEW_MS = 5 * 60_000;
/** The longest a record may live (expiresAt - issuedAt). */
export const ADDR_MAX_LIFETIME_MS = 7 * 24 * 3_600_000;
/** What a Seednode signs by default: valid for 24 h, published again every 8 h. */
export const ADDR_DEFAULT_TTL_MS = 24 * 3_600_000;
export const ADDR_MAX_ADDRS = 4;
/** A request or an answer is one frame of at most this many bytes. */
export const ADDR_MAX_FRAME_BYTES = 3 * 1024;

/**
 * Directory peers a Seednode and a Hub use when their config has no `directoryPeers` field: multiaddrs ending in `/p2p/<id>`.
 * The owner's Seednode at seed.daup.co.za (owner decision). A config with `"directoryPeers": []` means none.
 * A Seednode never publishes to itself (addrPublisher drops an entry with its own peer id).
 */
export const DEFAULT_DIRECTORY_PEERS: readonly string[] = Object.freeze([
  "/dns4/seed.daup.co.za/tcp/443/tls/ws/p2p/12D3KooWEwdwL4ZB6cuiFtDskE2eko5GEUQXCAENeZ5DF1DgHbR5",
]);

const did = z.string().startsWith("did:key:").max(200);
export const AddrRecordSchema = z.strictObject({
  type: z.literal("AddrRecord"),
  did,
  peerId: z.string().min(10).max(100),
  addrs: z.array(z.string().startsWith("/").max(300)).min(1).max(ADDR_MAX_ADDRS),
  seq: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  issuedAt: z.iso.datetime(),
  expiresAt: z.iso.datetime(),
  signature: z.string().regex(/^[0-9a-f]{128}$/),
});
export type AddrRecord = z.infer<typeof AddrRecordSchema>;

export const addrSigningInput = (r: Omit<AddrRecord, "signature">): string =>
  JSON.stringify([r.type, r.did, r.peerId, r.addrs, r.seq, r.issuedAt, r.expiresAt]);

export type AddrRecordErrorCode = "malformed" | "bad_signature" | "expired" | "not_yet_valid" | "bad_address" | "wrong_key" | "replay" | "unreachable" | "not_found";

export class AddrRecordError extends Error {
  constructor(readonly code: AddrRecordErrorCode, detail: string) {
    super(`AddrRecordError(${code}): ${detail}`);
    this.name = "AddrRecordError";
  }
}

/** Sign a record for `addrs` (each `/dns4/<host>/tcp/<port>/tls/ws/p2p/<peerId>`). */
export function signAddrRecord(signer: Signer, input: { addrs: string[]; seq: number; issuedAt: Date; ttlMs?: number }): AddrRecord {
  const d = publicKeyToDID(signer.publicKey);
  const unsigned = {
    type: "AddrRecord" as const, did: d, peerId: peerIdFromDid(d), addrs: input.addrs, seq: input.seq,
    issuedAt: input.issuedAt.toISOString(), expiresAt: new Date(input.issuedAt.getTime() + (input.ttlMs ?? ADDR_DEFAULT_TTL_MS)).toISOString(),
  };
  return { ...unsigned, signature: signDetachedWith(signer, ADDR_RECORD_DOMAIN, addrSigningInput(unsigned)) };
}

const PUBLIC_HOST = /^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
/** Names that look public but never are. */
const PRIVATE_TLD = /\.(local|localhost|localdomain|internal|intranet|lan|home|corp|private|invalid|example|test|arpa)$/;
const PUBLIC_ADDR = /^\/(?:dns4|dns6)\/([^/]+)\/tcp\/(\d{1,5})\/tls\/ws\/p2p\/([^/]+)$/;
/** Tests and local development only: plain ws and IP addresses. Never set in production. */
const LOCAL_ADDR = /^\/(?:ip4|ip6|dns4|dns6)\/[^/]+\/tcp\/\d{1,5}(?:\/tls)?\/ws\/p2p\/([^/]+)$/;

/** True for `/dns4|dns6/<public name>/tcp/<port>/tls/ws/p2p/<peerId>`. */
export function isPublicSeednodeAddr(addr: string, peerId: string): boolean {
  const m = PUBLIC_ADDR.exec(addr);
  if (!m || m[3] !== peerId) return false;
  const host = m[1]!;
  const port = Number(m[2]);
  return PUBLIC_HOST.test(host) && !PRIVATE_TLD.test(host) && port >= 1 && port <= 65_535;
}

export type AddrVerifyOptions = {
  now?: () => Date;
  /** Accept only a record for this DID (the one in the code). Else: "wrong_key". */
  expectDid?: string;
  /** Refuse a record with a lower sequence number than this one. */
  minSeq?: number;
  /** Tests and local development only. */
  allowLocalAddrs?: boolean;
};

/** Check a record. Throws `AddrRecordError`; returns the typed record only when every check passes. */
export function verifyAddrRecord(raw: unknown, opts: AddrVerifyOptions = {}): AddrRecord {
  const parsed = AddrRecordSchema.safeParse(raw);
  if (!parsed.success) throw new AddrRecordError("malformed", "not an address record");
  const r = parsed.data;
  if (!isDidKey(r.did)) throw new AddrRecordError("malformed", "the record has no valid Seednode ID");
  if (opts.expectDid !== undefined && r.did !== opts.expectDid) throw new AddrRecordError("wrong_key", "the record is for another Seednode key than the code");
  const { signature, ...unsigned } = r;
  if (!verifyDetached(ADDR_RECORD_DOMAIN, r.did, addrSigningInput(unsigned), signature)) throw new AddrRecordError("bad_signature", "the record is not signed by the Seednode key");
  if (r.peerId !== peerIdFromDid(r.did)) throw new AddrRecordError("wrong_key", "the peer id does not belong to the key");
  const now = (opts.now ?? (() => new Date()))().getTime();
  const issued = Date.parse(r.issuedAt);
  const expires = Date.parse(r.expiresAt);
  if (expires <= now) throw new AddrRecordError("expired", "the record has expired");
  if (issued > now + ADDR_MAX_SKEW_MS) throw new AddrRecordError("not_yet_valid", "the record is dated in the future");
  if (expires <= issued || expires - issued > ADDR_MAX_LIFETIME_MS) throw new AddrRecordError("malformed", "the record lifetime is not allowed");
  if (opts.minSeq !== undefined && r.seq < opts.minSeq) throw new AddrRecordError("replay", "the record is older than one already seen");
  for (const a of r.addrs) {
    const ok = isPublicSeednodeAddr(a, r.peerId) || (opts.allowLocalAddrs === true && LOCAL_ADDR.exec(a)?.[1] === r.peerId);
    if (!ok) throw new AddrRecordError("bad_address", "an address is not a public web name for this Seednode");
  }
  return r;
}

// â”€â”€ Directory (the store a directory peer keeps) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

export type AddrDirectory = {
  /** "stored" or "same" (already held) is success. */
  put(record: AddrRecord): "stored" | "same" | "replay" | "full";
  get(did: string): AddrRecord | null;
  readonly size: number;
};

export function createAddrDirectory(opts: { maxRecords: number; now?: () => Date }): AddrDirectory {
  const now = opts.now ?? (() => new Date());
  const records = new Map<string, AddrRecord>();
  const live = (r: AddrRecord): boolean => Date.parse(r.expiresAt) > now().getTime();
  const purge = (): void => {
    for (const [k, r] of records) if (!live(r)) records.delete(k);
  };
  return {
    put(record) {
      const old = records.get(record.did);
      if (old && live(old)) {
        if (record.seq < old.seq) return "replay";
        if (record.seq === old.seq) return record.signature === old.signature ? "same" : "replay";
      } else if (records.size >= opts.maxRecords) {
        purge();
        if (!records.has(record.did) && records.size >= opts.maxRecords) return "full";
      }
      records.set(record.did, record);
      return "stored";
    },
    get(d) {
      const r = records.get(d);
      if (!r) return null;
      if (!live(r)) {
        records.delete(d);
        return null;
      }
      return r;
    },
    get size() {
      purge();
      return records.size;
    },
  };
}

export type AddrHandlerOptions = {
  directory?: AddrDirectory;
  limits?: NodeLimitsInput;
  now?: () => Date;
  readTimeoutMs?: number;
  /** Tests and local development only: accept ws and IP addresses in records. */
  allowLocalAddrs?: boolean;
  onError?: (error: unknown) => void;
};

const NONE = JSON.stringify({ type: "AddrNone" });
const REFUSED_FRAME = JSON.stringify({ type: "AddrRefused" });
const STORED = JSON.stringify({ type: "AddrStored" });
const GetSchema = z.strictObject({ type: z.literal("AddrGet"), did });
const PutSchema = z.strictObject({ type: z.literal("AddrPut"), record: AddrRecordSchema });

/** Serve `/sapps/addr/1.0.0` on a node. Returns the store (put the node's own record in it) and a stop function. */
export async function registerAddrDirectory(node: HubNode, opts: AddrHandlerOptions = {}): Promise<{ directory: AddrDirectory; stop: () => Promise<void> }> {
  const now = opts.now ?? (() => new Date());
  const limits = parseNodeLimits(opts.limits);
  const directory = opts.directory ?? createAddrDirectory({ maxRecords: limits.maxDirectoryRecords, now });
  const limiter = rateLimiterFor(limits, "addr", () => now().getTime());
  await node.handle(SAPPS_ADDR_PROTOCOL, async (stream: Stream, connection: Connection) => {
    try {
      if (!limiter.allow(peerKey(connection))) return dropStream(stream);
      let raw: unknown;
      try {
        raw = JSON.parse(await readFrame(stream, ADDR_MAX_FRAME_BYTES, AbortSignal.timeout(opts.readTimeoutMs ?? 5_000)));
      } catch (error) {
        stream.abort(error instanceof Error ? error : new Error(String(error)));
        return;
      }
      try {
        const get = GetSchema.safeParse(raw);
        if (get.success) {
          const r = directory.get(get.data.did);
          const text = r ? JSON.stringify(r) : NONE;
          return await writeFrame(stream, text.length <= ADDR_MAX_FRAME_BYTES ? text : NONE);
        }
        const put = PutSchema.safeParse(raw);
        if (!put.success) return await writeFrame(stream, REFUSED_FRAME);
        const verified = verifyAddrRecord(put.data.record, { now, ...(opts.allowLocalAddrs ? { allowLocalAddrs: true } : {}) });
        const result = directory.put(verified);
        await writeFrame(stream, result === "stored" || result === "same" ? STORED : REFUSED_FRAME);
      } catch {
        await writeFrame(stream, REFUSED_FRAME).catch((error) => opts.onError?.(error));
      }
    } finally {
      await stream.close().catch(() => {});
    }
  }, { runOnLimitedConnection: true, ...streamOptions(limits.streams.addr) });
  return { directory, stop: async () => { await node.unhandle(SAPPS_ADDR_PROTOCOL); } };
}

// â”€â”€ Client side â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

async function exchange(node: HubNode, directoryAddr: string, request: unknown, signal: AbortSignal): Promise<unknown> {
  const connection = await node.dial(multiaddr(directoryAddr), { signal });
  const stream = await connection.newStream(SAPPS_ADDR_PROTOCOL, { signal, runOnLimitedConnection: true });
  try {
    await writeFrame(stream, JSON.stringify(request));
    return JSON.parse(await readFrame(stream, ADDR_MAX_FRAME_BYTES, signal));
  } catch (error) {
    stream.abort(error instanceof Error ? error : new Error(String(error)));
    throw error;
  } finally {
    await stream.close().catch(() => {});
  }
}

export type DirectoryClientOptions = { timeoutMs?: number; now?: () => Date; allowLocalAddrs?: boolean };

/** Send a record to each directory peer. Returns, per peer, whether it stored it. Never throws for a peer that is down. */
export async function publishAddrRecord(node: HubNode, directoryAddrs: readonly string[], record: AddrRecord, opts: DirectoryClientOptions = {}): Promise<Array<{ addr: string; ok: boolean }>> {
  return Promise.all(directoryAddrs.map(async (addr) => {
    try {
      const answer = await exchange(node, addr, { type: "AddrPut", record }, AbortSignal.timeout(opts.timeoutMs ?? 5_000));
      return { addr, ok: (answer as { type?: unknown }).type === "AddrStored" };
    } catch {
      return { addr, ok: false };
    }
  }));
}

/**
 * Ask the directory peers for the record of `did` and return the verified one with the highest sequence number.
 * Directory peers are asked at the same time. It returns soon after the first good answer (a short grace for
 * the others), so a dead peer does not slow it down. Throws `AddrRecordError`:
 *   "unreachable" (no directory peer answered), "not_found" (answers, but none holds a record),
 *   or the refusal code of the best bad record when no record passed (forged, expired, wrong key, replay, address).
 */
export async function lookupAddrRecord(node: HubNode, did: string, directoryAddrs: readonly string[], opts: DirectoryClientOptions & { minSeq?: number; graceMs?: number } = {}): Promise<AddrRecord> {
  const verifyOpts = { ...(opts.now ? { now: opts.now } : {}), expectDid: did, ...(opts.minSeq !== undefined ? { minSeq: opts.minSeq } : {}), ...(opts.allowLocalAddrs ? { allowLocalAddrs: true } : {}) };
  const good: AddrRecord[] = [];
  const refusals: AddrRecordError[] = [];
  let answered = 0;
  let firstGood!: () => void;
  const gotOne = new Promise<void>((ok) => { firstGood = ok; });
  const all = Promise.all(directoryAddrs.map(async (addr) => {
    let answer: unknown;
    try {
      answer = await exchange(node, addr, { type: "AddrGet", did }, AbortSignal.timeout(opts.timeoutMs ?? 5_000));
    } catch {
      return;
    }
    answered += 1;
    if ((answer as { type?: unknown } | null)?.type !== "AddrRecord") return;
    try {
      good.push(verifyAddrRecord(answer, verifyOpts));
      firstGood();
    } catch (error) {
      if (error instanceof AddrRecordError) refusals.push(error);
    }
  }));
  await Promise.race([gotOne, all]);
  if (good.length > 0) await Promise.race([all, new Promise((ok) => setTimeout(ok, opts.graceMs ?? 250).unref?.())]);
  if (good.length > 0) return good.reduce((a, b) => (b.seq > a.seq ? b : a));
  if (refusals.length > 0) throw refusals[0]!;
  throw new AddrRecordError(answered === 0 ? "unreachable" : "not_found", answered === 0 ? "no directory peer answered" : "no directory peer holds a record for this Seednode");
}

export type SeednodeLinkOptions = DirectoryClientOptions & { dialTimeoutMs?: number };

/**
 * A Hub's link to one Seednode named by a connection code. It keeps the last verified record, refuses an older
 * one (replay), and when a dial fails it asks the directory again, so a changed tunnel address heals with no new code.
 * shortcut: the highest sequence number seen is kept in memory, so after a restart an older record that has not expired
 * can be served once; it fails at the dial or the Noise handshake and the next lookup replaces it. Persist it if that matters.
 */
export class SeednodeLink {
  private record: AddrRecord | null = null;

  constructor(private readonly node: HubNode, readonly did: string, private readonly directories: readonly string[], private readonly opts: SeednodeLinkOptions = {}) {}

  /** The last verified record, or null before the first lookup. */
  get current(): AddrRecord | null {
    return this.record;
  }

  /** Look the record up now. Keeps the old record when the lookup fails. */
  async refresh(): Promise<AddrRecord> {
    const r = await lookupAddrRecord(this.node, this.did, this.directories, { ...this.opts, ...(this.record ? { minSeq: this.record.seq } : {}) });
    this.record = r;
    return r;
  }

  private async dialRecord(r: AddrRecord): Promise<Connection> {
    let last: unknown;
    for (const a of r.addrs) {
      try {
        return await this.node.dial(multiaddr(a), { signal: AbortSignal.timeout(this.opts.dialTimeoutMs ?? 5_000) });
      } catch (error) {
        last = error;
      }
    }
    throw last instanceof Error ? last : new Error("no address to dial");
  }

  /** Dial the Seednode. First dial failure: look the record up again and dial its (possibly new) addresses once. */
  async connect(): Promise<Connection> {
    const first = this.record ?? (await this.refresh());
    try {
      return await this.dialRecord(first);
    } catch (error) {
      const next = await this.refresh().catch(() => null);
      if (!next || (next.seq === first.seq && next.addrs.join() === first.addrs.join())) throw error;
      return await this.dialRecord(next);
    }
  }
}
