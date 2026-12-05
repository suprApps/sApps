/**
 * Helia block storage: TASK-P2P-020.
 *
 * `initHelia('node', dir)` keeps blocks and pins on disk under `dir` (blockstore-fs, datastore-fs).
 * `initHelia('browser', name)` keeps them in IndexedDB (blockstore-idb, datastore-idb).
 *
 * This node does storage only. Helia 7 builds its own libp2p node when it needs one and cannot be
 * handed the Hub's node, and bitswap would serve any block to any peer, so no libp2p, bitswap or
 * HTTP routing is attached here. The Hub's own libp2p node (network/node.ts) stays the only network
 * identity. Hubs exchange blocks over `/sapps/block/1.0.0` (network/blockExchange.ts), which answers
 * only through the block visibility policy (P2P-021): a Hub never serves another Hub's private blocks.
 */
import { createHeliaLight } from "helia/light";
import type { Helia } from "helia";
import { CID } from "multiformats/cid";
import * as raw from "multiformats/codecs/raw";
import { sha256 } from "multiformats/hashes/sha2";

export type StorageEnv = "node" | "browser";

export class InvalidStorageConfig extends Error {
  constructor(detail: string) {
    super(`InvalidStorageConfig: ${detail}`);
    this.name = "InvalidStorageConfig";
  }
}

/**
 * Open a Helia node on persistent storage and start it.
 * @param env       'node' (files) or 'browser' (IndexedDB)
 * @param basePath  node: a directory, created if missing. browser: the IndexedDB database name.
 */
export async function initHelia(env: StorageEnv, basePath: string): Promise<Helia> {
  if (typeof basePath !== "string" || basePath.trim() === "") throw new InvalidStorageConfig("basePath is required");

  if (env === "node") {
    const { FsBlockstore } = await import("blockstore-fs");
    const { FsDatastore } = await import("datastore-fs");
    const { join } = await import("node:path");
    const blockstore = new FsBlockstore(join(basePath, "blocks"));
    const datastore = new FsDatastore(join(basePath, "data"));
    return createHeliaLight({ blockstore, datastore }).start();
  }
  if (env === "browser") {
    const { IDBBlockstore } = await import("blockstore-idb");
    const { IDBDatastore } = await import("datastore-idb");
    const blockstore = new IDBBlockstore(`${basePath}-blocks`);
    const datastore = new IDBDatastore(`${basePath}-data`);
    await blockstore.open();
    await datastore.open();
    return createHeliaLight({ blockstore, datastore }).start();
  }
  throw new InvalidStorageConfig(`unknown environment '${String(env)}'`);
}

/** Stop the node and release its files. Safe to call twice. */
export async function closeHelia(helia: Helia): Promise<void> {
  await helia.stop();
}

/** Store bytes as a raw block. The CID is the hash of the bytes, so equal bytes always give the same CID. */
export async function putBlock(helia: Helia, bytes: Uint8Array): Promise<CID> {
  const cid = CID.createV1(raw.code, await sha256.digest(bytes));
  await helia.blockstore.put(cid, bytes);
  return cid;
}

/** Read a block. The bytes are checked against the CID before they are returned. */
export async function getBlock(helia: Helia, cid: CID): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  for await (const chunk of helia.blockstore.get(cid)) chunks.push(chunk);
  // Always a plain Uint8Array: the file store hands back Node Buffers.
  const bytes = Uint8Array.from(concat(chunks));
  const check = await sha256.digest(bytes);
  if (cid.multihash.code !== sha256.code || !equal(check.digest, cid.multihash.digest)) {
    throw new Error(`block ${cid.toString()} does not match its CID`);
  }
  return bytes;
}

export const hasBlock = (helia: Helia, cid: CID): Promise<boolean> => Promise.resolve(helia.blockstore.has(cid));

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

function equal(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}
