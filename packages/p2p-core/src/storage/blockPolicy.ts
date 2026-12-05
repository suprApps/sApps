/**
 * Block visibility policy: TASK-P2P-021, REQ-P2P-031.
 *
 *   PUBLIC      any peer may fetch it
 *   SHARED_B2B  only the DIDs on the block's allow list
 *   PRIVATE     no remote peer, ever
 *
 * Rules that keep it safe:
 *  - A block with no recorded class is PRIVATE. Nothing is public by accident.
 *  - A remote request is judged on the DID of an AUTHENTICATED peer. `requesterFromPeerId` turns the
 *    peer id a Noise handshake proved into that DID; a DID a peer merely claims is never used.
 *  - A missing block and a denied block give the same error, so a peer cannot probe what exists.
 *  - The same bytes always have the same CID, so a CID has one class. Storing it again with another class
 *    is refused; changing a class is a separate, explicit call.
 *
 * Local reads (the Hub's own code) use `getBlock` and are not limited. `serveBlock` is the only path
 * a network handler may use; the block protocol handler (network/blockExchange.ts) is that handler.
 */
import type Database from "better-sqlite3";
import type { Helia } from "helia";
import { CID } from "multiformats/cid";
import * as raw from "multiformats/codecs/raw";
import { sha256 } from "multiformats/hashes/sha2";
import type { PeerId } from "@libp2p/interface";
import { didToPublicKey, publicKeyToDID } from "../identity/did.js";
import { getBlock } from "./helia.js";

export const BLOCK_CLASSES = ["PUBLIC", "SHARED_B2B", "PRIVATE"] as const;
export type BlockClass = (typeof BLOCK_CLASSES)[number];

export type BlockClassification = {
  class: BlockClass;
  /** DIDs allowed to fetch a SHARED_B2B block. Always empty for the other classes. */
  allowedPeers: string[];
};

/** An authenticated remote peer. `null` means the peer is unauthenticated. */
export type PeerIdentity = { did: string } | null;

export class UnauthorizedBlockRequest extends Error {
  constructor() {
    super("UnauthorizedBlockRequest: block not available to this peer");
    this.name = "UnauthorizedBlockRequest";
  }
}

export class BlockClassConflict extends Error {
  constructor(cid: string, existing: BlockClass, wanted: BlockClass) {
    super(`BlockClassConflict: block ${cid} is already ${existing}; asked to store it as ${wanted}`);
    this.name = "BlockClassConflict";
  }
}

export class InvalidBlockClassification extends Error {
  constructor(detail: string) {
    super(`InvalidBlockClassification: ${detail}`);
    this.name = "InvalidBlockClassification";
  }
}

const isDidKey = (did: unknown): did is string => {
  if (typeof did !== "string") return false;
  try {
    didToPublicKey(did);
    return true;
  } catch {
    return false;
  }
};

/**
 * Work out a block's classification from the metadata given at write time.
 * No metadata, an unknown class, or a bad allow list: throws, or (for no metadata) PRIVATE.
 */
export function classifyBlock(metadata?: { class?: BlockClass; allowedPeers?: readonly string[] } | null): BlockClassification {
  if (metadata === undefined || metadata === null || metadata.class === undefined) return { class: "PRIVATE", allowedPeers: [] };
  if (!(BLOCK_CLASSES as readonly string[]).includes(metadata.class)) throw new InvalidBlockClassification(`unknown class '${String(metadata.class)}'`);
  if (metadata.class !== "SHARED_B2B") {
    if (metadata.allowedPeers && metadata.allowedPeers.length > 0) throw new InvalidBlockClassification(`${metadata.class} blocks take no allow list`);
    return { class: metadata.class, allowedPeers: [] };
  }
  const peers = metadata.allowedPeers ?? [];
  const bad = peers.find((p) => !isDidKey(p));
  if (bad !== undefined) throw new InvalidBlockClassification("allow list holds a value that is not a did:key");
  return { class: "SHARED_B2B", allowedPeers: [...new Set(peers)].sort() };
}

/** The decision. Pure: same inputs, same answer. Anything unexpected is a deny. */
export function checkBlockAccess(block: BlockClassification, requestingPeer: PeerIdentity): "allow" | "deny" {
  if (block.class === "PUBLIC") return "allow";
  if (block.class === "SHARED_B2B") {
    const did = requestingPeer?.did;
    return typeof did === "string" && block.allowedPeers.includes(did) ? "allow" : "deny";
  }
  return "deny";
}

/** The DID of a peer whose id was proven by the Noise handshake. Null for a peer with no Ed25519 key. */
export function requesterFromPeerId(peerId: Pick<PeerId, "type" | "publicKey">): PeerIdentity {
  if (peerId.type !== "Ed25519" || !peerId.publicKey) return null;
  return { did: publicKeyToDID(peerId.publicKey.raw) };
}

// ── The store: Helia plus a class for every block ────────────────────────────

export function initBlockClasses(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS block_classes (
      cid          TEXT PRIMARY KEY,
      class        TEXT NOT NULL CHECK (class IN ('PUBLIC', 'SHARED_B2B', 'PRIVATE')),
      allowedPeers TEXT NOT NULL DEFAULT '[]'
    );
  `);
}

export type ClassifiedStore = { helia: Helia; db: Database.Database };

/** What is recorded for a CID. A CID with no row is PRIVATE. */
export function getClassification(store: ClassifiedStore, cid: CID): BlockClassification {
  const row = store.db.prepare("SELECT class, allowedPeers FROM block_classes WHERE cid = ?").get(cid.toString()) as
    | { class: BlockClass; allowedPeers: string }
    | undefined;
  if (!row) return { class: "PRIVATE", allowedPeers: [] };
  return { class: row.class, allowedPeers: JSON.parse(row.allowedPeers) as string[] };
}

const same = (a: BlockClassification, b: BlockClassification) => a.class === b.class && a.allowedPeers.join() === b.allowedPeers.join();

/** Store bytes with a class (default PRIVATE). Returns the CID. Refuses to re-store a block under a different class. */
export async function putClassifiedBlock(
  store: ClassifiedStore,
  bytes: Uint8Array,
  metadata?: { class?: BlockClass; allowedPeers?: readonly string[] }
): Promise<CID> {
  const wanted = classifyBlock(metadata);
  const cid = CID.createV1(raw.code, await sha256.digest(bytes));
  const key = cid.toString();
  const existing = store.db.prepare("SELECT 1 FROM block_classes WHERE cid = ?").get(key);
  if (existing && !same(getClassification(store, cid), wanted)) throw new BlockClassConflict(key, getClassification(store, cid).class, wanted.class);

  // Record the class first: a crash between the two steps leaves a class with no block, never a block with no class.
  store.db.prepare("INSERT OR IGNORE INTO block_classes (cid, class, allowedPeers) VALUES (?, ?, ?)").run(key, wanted.class, JSON.stringify(wanted.allowedPeers));
  await store.helia.blockstore.put(cid, bytes);
  return cid;
}

/** Change a block's class on purpose. The caller is the Hub itself, never a remote peer. */
export function setBlockClass(store: ClassifiedStore, cid: CID, metadata: { class: BlockClass; allowedPeers?: readonly string[] }): BlockClassification {
  const next = classifyBlock(metadata);
  store.db
    .prepare("INSERT INTO block_classes (cid, class, allowedPeers) VALUES (?, ?, ?) ON CONFLICT(cid) DO UPDATE SET class = excluded.class, allowedPeers = excluded.allowedPeers")
    .run(cid.toString(), next.class, JSON.stringify(next.allowedPeers));
  return next;
}

/**
 * The only way a network handler may read a block for a remote peer.
 * Throws UnauthorizedBlockRequest when the block is missing OR the peer may not have it: same error, same text.
 */
export async function serveBlock(store: ClassifiedStore, cid: CID, requestingPeer: PeerIdentity): Promise<Uint8Array> {
  if (checkBlockAccess(getClassification(store, cid), requestingPeer) === "deny") throw new UnauthorizedBlockRequest();
  try {
    return await getBlock(store.helia, cid);
  } catch {
    throw new UnauthorizedBlockRequest();
  }
}

/** For a local caller (the Hub's own code): no peer check. Never call this from a network handler. */
export const getLocalBlock = (store: ClassifiedStore, cid: CID): Promise<Uint8Array> => getBlock(store.helia, cid);
