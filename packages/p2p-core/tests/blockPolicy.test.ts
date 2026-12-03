// TASK-P2P-021: who may fetch which block.
import { describe, it, expect, afterEach, beforeEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import fc from "fast-check";
import { CID } from "multiformats/cid";
import * as raw from "multiformats/codecs/raw";
import { sha256 } from "multiformats/hashes/sha2";
import { generateKeyPair as generateLibp2pKey } from "@libp2p/crypto/keys";
import { peerIdFromPrivateKey } from "@libp2p/peer-id";
import { initHelia, closeHelia } from "../src/storage/helia.js";
import {
  initBlockClasses, putClassifiedBlock, serveBlock, getLocalBlock, getClassification, setBlockClass, classifyBlock,
  checkBlockAccess, requesterFromPeerId, UnauthorizedBlockRequest, BlockClassConflict, InvalidBlockClassification,
  type ClassifiedStore, type BlockClassification, type PeerIdentity,
} from "../src/storage/blockPolicy.js";
import { generateKeyPair, publicKeyToDID } from "../src/identity/did.js";

const newDid = () => publicKeyToDID(generateKeyPair().publicKey);
const ALICE: PeerIdentity = { did: newDid() };
const BOB: PeerIdentity = { did: newDid() };
const EVE: PeerIdentity = { did: newDid() };
const bytes = (...n: number[]) => Uint8Array.from(n);

let dir: string;
let store: ClassifiedStore;
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "sapps-policy-"));
  const db = new Database(":memory:");
  initBlockClasses(db);
  store = { helia: await initHelia("node", dir), db };
});
afterEach(async () => {
  await closeHelia(store.helia);
  rmSync(dir, { recursive: true, force: true });
});

describe("the access rule (pure)", () => {
  const pub: BlockClassification = { class: "PUBLIC", allowedPeers: [] };
  const shared: BlockClassification = { class: "SHARED_B2B", allowedPeers: [ALICE!.did] };
  const priv: BlockClassification = { class: "PRIVATE", allowedPeers: [] };

  it("PUBLIC: any peer, even an unauthenticated one", () => {
    for (const p of [ALICE, BOB, null]) expect(checkBlockAccess(pub, p)).toBe("allow");
  });

  it("SHARED_B2B: the listed DID only", () => {
    expect(checkBlockAccess(shared, ALICE)).toBe("allow");
    expect(checkBlockAccess(shared, BOB)).toBe("deny");
    expect(checkBlockAccess(shared, null)).toBe("deny");
  });

  it("SHARED_B2B with an empty allow list denies everyone", () => {
    for (const p of [ALICE, BOB, null]) expect(checkBlockAccess({ class: "SHARED_B2B", allowedPeers: [] }, p)).toBe("deny");
  });

  it("PRIVATE: denied to every remote peer", () => {
    for (const p of [ALICE, BOB, null]) expect(checkBlockAccess(priv, p)).toBe("deny");
  });

  it("an unknown class, or a bad peer value, is a deny", () => {
    expect(checkBlockAccess({ class: "WHATEVER" as never, allowedPeers: [] }, ALICE)).toBe("deny");
    expect(checkBlockAccess(shared, { did: undefined as never })).toBe("deny");
    expect(checkBlockAccess(shared, { did: ALICE!.did.toUpperCase() })).toBe("deny");
  });

  it("fuzz: PRIVATE is never allowed, PUBLIC always is, SHARED only when listed", () => {
    fc.assert(
      fc.property(fc.string(), fc.array(fc.string(), { maxLength: 4 }), fc.boolean(), (did, list, nobody) => {
        const who: PeerIdentity = nobody ? null : { did };
        return (
          checkBlockAccess({ class: "PRIVATE", allowedPeers: list }, who) === "deny" &&
          checkBlockAccess({ class: "PUBLIC", allowedPeers: list }, who) === "allow" &&
          checkBlockAccess({ class: "SHARED_B2B", allowedPeers: list }, who) === (!nobody && list.includes(did) ? "allow" : "deny")
        );
      }),
      { numRuns: 500 }
    );
  });
});

describe("classifyBlock", () => {
  it("no metadata means PRIVATE", () => {
    expect(classifyBlock()).toEqual({ class: "PRIVATE", allowedPeers: [] });
    expect(classifyBlock(null)).toEqual({ class: "PRIVATE", allowedPeers: [] });
    expect(classifyBlock({})).toEqual({ class: "PRIVATE", allowedPeers: [] });
  });

  it("keeps the class, sorts and de-duplicates the allow list", () => {
    const [a, b] = [ALICE!.did, BOB!.did];
    expect(classifyBlock({ class: "SHARED_B2B", allowedPeers: [b, a, b] })).toEqual({ class: "SHARED_B2B", allowedPeers: [a, b].sort() });
    expect(classifyBlock({ class: "PUBLIC" })).toEqual({ class: "PUBLIC", allowedPeers: [] });
  });

  it("rejects an unknown class, a non-DID in the list, and a list on a non-shared block", () => {
    expect(() => classifyBlock({ class: "SECRET" as never })).toThrow(InvalidBlockClassification);
    expect(() => classifyBlock({ class: "SHARED_B2B", allowedPeers: ["not-a-did"] })).toThrow(InvalidBlockClassification);
    expect(() => classifyBlock({ class: "PUBLIC", allowedPeers: [ALICE!.did] })).toThrow(/no allow list/);
    expect(() => classifyBlock({ class: "PRIVATE", allowedPeers: [ALICE!.did] })).toThrow(/no allow list/);
  });
});

describe("serving blocks to remote peers", () => {
  it("PUBLIC block: any peer gets the bytes", async () => {
    const cid = await putClassifiedBlock(store, bytes(1, 2, 3), { class: "PUBLIC" });
    for (const p of [ALICE, EVE, null]) expect(await serveBlock(store, cid, p)).toEqual(bytes(1, 2, 3));
  });

  it("SHARED_B2B block: the listed DID gets it, everyone else is refused", async () => {
    const cid = await putClassifiedBlock(store, bytes(4, 5), { class: "SHARED_B2B", allowedPeers: [ALICE!.did, BOB!.did] });
    expect(await serveBlock(store, cid, ALICE)).toEqual(bytes(4, 5));
    expect(await serveBlock(store, cid, BOB)).toEqual(bytes(4, 5));
    await expect(serveBlock(store, cid, EVE)).rejects.toThrow(UnauthorizedBlockRequest);
    await expect(serveBlock(store, cid, null)).rejects.toThrow(UnauthorizedBlockRequest);
  });

  it("PRIVATE block: refused to everyone remote, but the Hub reads it locally", async () => {
    const cid = await putClassifiedBlock(store, bytes(7, 7), { class: "PRIVATE" });
    for (const p of [ALICE, BOB, EVE, null]) await expect(serveBlock(store, cid, p)).rejects.toThrow(UnauthorizedBlockRequest);
    expect(await getLocalBlock(store, cid)).toEqual(bytes(7, 7));
  });

  it("a block stored with no class is PRIVATE", async () => {
    const cid = await putClassifiedBlock(store, bytes(8));
    expect(getClassification(store, cid)).toEqual({ class: "PRIVATE", allowedPeers: [] });
    await expect(serveBlock(store, cid, ALICE)).rejects.toThrow(UnauthorizedBlockRequest);
  });

  it("a block put straight into Helia, with no class on record, is not served", async () => {
    const data = bytes(9, 9, 9);
    const cid = CID.createV1(raw.code, await sha256.digest(data));
    await store.helia.blockstore.put(cid, data);
    expect(getClassification(store, cid).class).toBe("PRIVATE");
    await expect(serveBlock(store, cid, ALICE)).rejects.toThrow(UnauthorizedBlockRequest);
  });

  it("a missing block and a refused block give the same error: no way to probe what exists", async () => {
    const hidden = await putClassifiedBlock(store, bytes(1), { class: "PRIVATE" });
    const missing = CID.createV1(raw.code, await sha256.digest(bytes(250, 251)));
    const err = async (cid: CID) => serveBlock(store, cid, EVE).then(() => null, (e: Error) => e);
    const [a, b] = [await err(hidden), await err(missing)];
    expect(a).toBeInstanceOf(UnauthorizedBlockRequest);
    expect(b).toBeInstanceOf(UnauthorizedBlockRequest);
    expect(a!.message).toBe(b!.message);
    expect(a!.message).not.toMatch(/private|exist|missing|not found/i);
  });

  it("an allowed peer asking for a CID that was never stored gets the same error", async () => {
    const missing = CID.createV1(raw.code, await sha256.digest(bytes(77)));
    await putClassifiedBlock(store, bytes(78), { class: "PUBLIC" });
    await expect(serveBlock(store, missing, ALICE)).rejects.toThrow(UnauthorizedBlockRequest);
  });
});

describe("changing a class", () => {
  it("storing the same bytes again with the same class is fine", async () => {
    const a = await putClassifiedBlock(store, bytes(1), { class: "PUBLIC" });
    const b = await putClassifiedBlock(store, bytes(1), { class: "PUBLIC" });
    expect(a.equals(b)).toBe(true);
  });

  it("storing the same bytes under another class is refused, and the first class stays", async () => {
    const cid = await putClassifiedBlock(store, bytes(2), { class: "PRIVATE" });
    await expect(putClassifiedBlock(store, bytes(2), { class: "PUBLIC" })).rejects.toThrow(BlockClassConflict);
    await expect(putClassifiedBlock(store, bytes(2), { class: "SHARED_B2B", allowedPeers: [ALICE!.did] })).rejects.toThrow(BlockClassConflict);
    expect(getClassification(store, cid).class).toBe("PRIVATE");
    await expect(serveBlock(store, cid, ALICE)).rejects.toThrow(UnauthorizedBlockRequest);
  });

  it("setBlockClass changes it on purpose, and the new rule applies at once", async () => {
    const cid = await putClassifiedBlock(store, bytes(3), { class: "PUBLIC" });
    expect(await serveBlock(store, cid, EVE)).toEqual(bytes(3));
    setBlockClass(store, cid, { class: "SHARED_B2B", allowedPeers: [ALICE!.did] });
    await expect(serveBlock(store, cid, EVE)).rejects.toThrow(UnauthorizedBlockRequest);
    expect(await serveBlock(store, cid, ALICE)).toEqual(bytes(3));
    setBlockClass(store, cid, { class: "PRIVATE" });
    await expect(serveBlock(store, cid, ALICE)).rejects.toThrow(UnauthorizedBlockRequest);
  });

  it("setBlockClass checks its input", async () => {
    const cid = await putClassifiedBlock(store, bytes(3), { class: "PUBLIC" });
    expect(() => setBlockClass(store, cid, { class: "SHARED_B2B", allowedPeers: ["nope"] })).toThrow(InvalidBlockClassification);
    expect(getClassification(store, cid).class).toBe("PUBLIC");
  });

  it("the class survives a restart (it is on disk with the block)", async () => {
    const file = join(dir, "classes.db");
    const db = new Database(file);
    initBlockClasses(db);
    const s: ClassifiedStore = { helia: store.helia, db };
    const cid = await putClassifiedBlock(s, bytes(6), { class: "SHARED_B2B", allowedPeers: [ALICE!.did] });
    db.close();
    const again = new Database(file);
    initBlockClasses(again);
    expect(getClassification({ helia: store.helia, db: again }, cid)).toEqual({ class: "SHARED_B2B", allowedPeers: [ALICE!.did] });
    again.close();
  });
});

describe("who is asking: only an authenticated peer id counts", () => {
  it("the DID comes from the peer id's Ed25519 key, the same key as the hub's did:key", async () => {
    const key = generateKeyPair();
    const peerId = peerIdFromPrivateKey(await (await import("@libp2p/crypto/keys")).generateKeyPairFromSeed("Ed25519", key.privateKey));
    expect(requesterFromPeerId(peerId)).toEqual({ did: publicKeyToDID(key.publicKey) });
  });

  it("a peer id with no Ed25519 key gives no identity (so only PUBLIC blocks)", async () => {
    const secp = peerIdFromPrivateKey(await generateLibp2pKey("secp256k1"));
    expect(requesterFromPeerId(secp)).toBeNull();
  });

  it("end to end: a block shared with one hub is served to that hub's peer id only", async () => {
    const hubKey = generateKeyPair();
    const other = generateKeyPair();
    const { generateKeyPairFromSeed } = await import("@libp2p/crypto/keys");
    const hubPeer = peerIdFromPrivateKey(await generateKeyPairFromSeed("Ed25519", hubKey.privateKey));
    const otherPeer = peerIdFromPrivateKey(await generateKeyPairFromSeed("Ed25519", other.privateKey));
    const cid = await putClassifiedBlock(store, bytes(5, 5), { class: "SHARED_B2B", allowedPeers: [publicKeyToDID(hubKey.publicKey)] });
    expect(await serveBlock(store, cid, requesterFromPeerId(hubPeer))).toEqual(bytes(5, 5));
    await expect(serveBlock(store, cid, requesterFromPeerId(otherPeer))).rejects.toThrow(UnauthorizedBlockRequest);
  });
});
