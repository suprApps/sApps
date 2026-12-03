/**
 * DHT discovery: TASK-P2P-011.
 *
 * A Hub publishes a signed HubPeerRecord (public data only) under a key built from its own DID.
 * Because the DID is in the key and the record must be signed by that DID, nobody else can
 * publish or overwrite a record for it. Every record is checked before it is published, when a
 * DHT node stores it, and again when it is read. Unsigned or wrongly signed records are dropped.
 */
import { z } from "zod";
import { PublicHubMetadataSchema } from "@sapps/shared-schemas";
import { didToPublicKey, publicKeyToDID, signDetachedWith, verifyDetached, type Signer } from "../identity/did.js";
import type { HubNode } from "./node.js";
import type { Selectors, Validators } from "@libp2p/kad-dht";

export const HUB_PEER_RECORD_DOMAIN = "sapps.hub-peer-record.v1";
export const HUB_PEER_KEY_NAMESPACE = "sapps-hub";
/** A record dated further ahead than this is refused. */
export const MAX_CLOCK_SKEW_MS = 5 * 60_000;

const PublicHubFields = PublicHubMetadataSchema.omit({ publicEndpoints: true, did: true });

export const HubPeerRecordSchema = PublicHubFields.extend({
  did: z.string().startsWith("did:key:"),
  /** libp2p multiaddrs, e.g. "/ip4/203.0.113.7/tcp/4001/p2p/12D3Koo..." */
  publicEndpoints: z.array(z.string().startsWith("/").max(512)).max(16),
  publishedAt: z.iso.datetime(),
  /** The DID that signed. Must equal `did`. */
  signedBy: z.string().startsWith("did:key:"),
  /** Ed25519 signature (hex) over the other fields. */
  signature: z.string().regex(/^[0-9a-f]{128}$/),
}).strict();

export type HubPeerRecord = z.infer<typeof HubPeerRecordSchema>;
export type UnsignedHubPeerRecord = Omit<HubPeerRecord, "signedBy" | "signature">;

export class InvalidPeerRecord extends Error {
  constructor(reason: string) {
    super(`InvalidPeerRecord: ${reason}`);
    this.name = "InvalidPeerRecord";
  }
}

/** One fixed-order array: the same record always gives the same bytes to sign. */
function signingMessage(r: Omit<HubPeerRecord, "signature">): string {
  return JSON.stringify([r.hubId, r.did, r.vertical, r.name, r.publicEndpoints, r.capabilities, r.status, r.publishedAt, r.signedBy]);
}

/** Sign a record with the hub's key. The signer's key must be the one in `record.did`. */
export function signHubPeerRecord(record: UnsignedHubPeerRecord, signer: Signer): HubPeerRecord {
  if (publicKeyToDID(signer.publicKey) !== record.did) throw new InvalidPeerRecord("the signing key is not the record's DID");
  const withSigner = { ...record, signedBy: record.did };
  const signed = { ...withSigner, signature: signDetachedWith(signer, HUB_PEER_RECORD_DOMAIN, signingMessage(withSigner)) };
  return HubPeerRecordSchema.parse(signed);
}

export type VerifyOptions = {
  now?: number;
  /** Refuse a record published longer ago than this. */
  maxAgeMs?: number;
};

/** Check shape, signer and signature (and age, when asked). Returns the clean record or throws. */
export function verifyHubPeerRecord(value: unknown, opts: VerifyOptions = {}): HubPeerRecord {
  const parsed = HubPeerRecordSchema.safeParse(value);
  if (!parsed.success) throw new InvalidPeerRecord(`bad shape: ${parsed.error.issues[0]?.path.join(".") || "(root)"}`);
  const r = parsed.data;
  if (r.signedBy !== r.did) throw new InvalidPeerRecord("signed by a different DID than the record's own");
  try {
    didToPublicKey(r.did);
  } catch {
    throw new InvalidPeerRecord("the DID is not a valid did:key");
  }
  const { signature, ...rest } = r;
  if (!verifyDetached(HUB_PEER_RECORD_DOMAIN, r.did, signingMessage(rest), signature)) throw new InvalidPeerRecord("signature does not match");

  const now = opts.now ?? Date.now();
  const at = Date.parse(r.publishedAt);
  if (at > now + MAX_CLOCK_SKEW_MS) throw new InvalidPeerRecord("dated in the future");
  if (opts.maxAgeMs !== undefined && at < now - opts.maxAgeMs) throw new InvalidPeerRecord("too old");
  return r;
}

// â”€â”€ DHT wiring â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

const enc = new TextEncoder();
const dec = new TextDecoder();

export const peerRecordKey = (did: string): Uint8Array => enc.encode(`/${HUB_PEER_KEY_NAMESPACE}/${did}`);

function decode(bytes: Uint8Array): unknown {
  try {
    return JSON.parse(dec.decode(bytes));
  } catch {
    throw new InvalidPeerRecord("not JSON");
  }
}

/** Runs on every DHT node that is asked to store or return a record. */
const validatePeerRecord = (key: Uint8Array, value: Uint8Array): void => {
  const record = verifyHubPeerRecord(decode(value));
  if (dec.decode(key) !== dec.decode(peerRecordKey(record.did))) throw new InvalidPeerRecord("record stored under another DID's key");
};

/** Of several valid records, the most recently published one. */
const selectNewestPeerRecord = (_key: Uint8Array, records: Uint8Array[]): number => {
  let best = 0;
  let bestAt = -Infinity;
  records.forEach((bytes, i) => {
    try {
      const at = Date.parse(verifyHubPeerRecord(decode(bytes)).publishedAt);
      if (at > bestAt) {
        best = i;
        bestAt = at;
      }
    } catch {
      /* an invalid record never wins */
    }
  });
  return best;
};

export const peerRecordValidators: Validators = { [HUB_PEER_KEY_NAMESPACE]: validatePeerRecord };
export const peerRecordSelectors: Selectors = { [HUB_PEER_KEY_NAMESPACE]: selectNewestPeerRecord };

type DhtLike = {
  put(key: Uint8Array, value: Uint8Array, options?: { signal?: AbortSignal }): AsyncIterable<unknown>;
  get(key: Uint8Array, options?: { signal?: AbortSignal }): AsyncIterable<unknown>;
};
const dhtOf = (node: HubNode): DhtLike => (node.services as unknown as { dht: DhtLike }).dht;

export type DiscoveryOptions = {
  /** Give up on the DHT after this long. */
  timeoutMs: number;
  now?: number;
};

/**
 * Publish a signed record. The record is checked first, so a bad one never leaves this node.
 * Throws InvalidPeerRecord if it does not verify. Returns `{ reached: false }` when the node has no
 * peers to publish to (island mode). That is not an error: announce again once the node is online.
 */
export async function announcePeer(node: HubNode, record: HubPeerRecord, opts: DiscoveryOptions): Promise<{ reached: boolean }> {
  const clean = verifyHubPeerRecord(record, opts.now !== undefined ? { now: opts.now } : {});
  if (node.getConnections().length === 0) return { reached: false };
  const signal = AbortSignal.timeout(opts.timeoutMs);
  const value = enc.encode(JSON.stringify(clean));
  try {
    for await (const _event of dhtOf(node).put(peerRecordKey(clean.did), value, { signal })) void _event;
  } catch (error) {
    if (errName(error) !== "NoPeersError") throw error;
    return { reached: false };
  }
  return { reached: true };
}

/**
 * Look a hub up by DID. Returns the newest record that verifies, or null when there is none.
 * Records that are unsigned, wrongly signed, for another DID, or older than `maxAgeMs` are dropped.
 */
export async function findPeer(node: HubNode, did: string, opts: DiscoveryOptions & { maxAgeMs?: number }): Promise<HubPeerRecord | null> {
  const signal = AbortSignal.timeout(opts.timeoutMs);
  const verify: VerifyOptions = { ...(opts.now !== undefined ? { now: opts.now } : {}), ...(opts.maxAgeMs !== undefined ? { maxAgeMs: opts.maxAgeMs } : {}) };
  let best: HubPeerRecord | null = null;
  try {
    for await (const event of dhtOf(node).get(peerRecordKey(did), { signal })) {
      const e = event as { name?: string; value?: Uint8Array };
      if (e.name !== "VALUE" || !(e.value instanceof Uint8Array)) continue;
      try {
        const record = verifyHubPeerRecord(decode(e.value), verify);
        if (record.did !== did) continue;
        if (best === null || Date.parse(record.publishedAt) > Date.parse(best.publishedAt)) best = record;
      } catch {
        /* drop it */
      }
    }
  } catch (error) {
    if (!isLookupMiss(error)) throw error;
  }
  return best;
}

const errName = (e: unknown): string => (e instanceof Error ? e.name : "");
/** Nothing found, nobody to ask, or out of time: all mean "no record". */
const isLookupMiss = (e: unknown): boolean =>
  ["NoPeersError", "NotFoundError", "QueryAbortedError", "AbortError", "TimeoutError"].includes(errName(e)) ||
  /no peers|not found|abort|timed? ?out/i.test(String((e as Error)?.message));
