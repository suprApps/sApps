// TASK-P2P-022: the Filecoin pin stub.
import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { CID } from "multiformats/cid";
import * as raw from "multiformats/codecs/raw";
import { sha256 } from "multiformats/hashes/sha2";
import { initHelia, closeHelia } from "../src/storage/helia.js";
import { initBlockClasses, putClassifiedBlock, setBlockClass, type ClassifiedStore } from "../src/storage/blockPolicy.js";
import { createFilecoinPinService, PinNotPermitted, type FilecoinPinService } from "../src/storage/filecoin.js";
import { generateKeyPair, publicKeyToDID } from "../src/identity/did.js";

let dir: string;
let store: ClassifiedStore;
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "sapps-pin-"));
  const db = new Database(":memory:");
  initBlockClasses(db);
  store = { helia: await initHelia("node", dir), db };
});
afterEach(async () => {
  await closeHelia(store.helia);
  rmSync(dir, { recursive: true, force: true });
});

const bytes = (...n: number[]) => Uint8Array.from(n);

describe("Filecoin pin stub", () => {
  it("returns PinPending for a PUBLIC block, and says which CID", async () => {
    const cid = await putClassifiedBlock(store, bytes(1, 2), { class: "PUBLIC" });
    const result = await createFilecoinPinService({ store }).pin(cid);
    expect(result).toEqual({ status: "PinPending", cid: cid.toString() });
  });

  it("logs the intent, with the CID and nothing else", async () => {
    const log = vi.fn();
    const cid = await putClassifiedBlock(store, bytes(3), { class: "PUBLIC" });
    await createFilecoinPinService({ store, log }).pin(cid);
    expect(log).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith("filecoin pin requested", { cid: cid.toString() });
  });

  it("pinning twice gives the same answer", async () => {
    const cid = await putClassifiedBlock(store, bytes(4), { class: "PUBLIC" });
    const svc = createFilecoinPinService({ store });
    expect(await svc.pin(cid)).toEqual(await svc.pin(cid));
  });

  it("is quiet by default: no log function, no console output", async () => {
    const spy = vi.spyOn(console, "log").mockImplementation(() => {});
    const cid = await putClassifiedBlock(store, bytes(5), { class: "PUBLIC" });
    await createFilecoinPinService({ store }).pin(cid);
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });
});

describe("what may be pinned", () => {
  it("PRIVATE and SHARED_B2B blocks are refused, and nothing is logged", async () => {
    const log = vi.fn();
    const svc = createFilecoinPinService({ store, log });
    const priv = await putClassifiedBlock(store, bytes(6), { class: "PRIVATE" });
    const shared = await putClassifiedBlock(store, bytes(7), { class: "SHARED_B2B", allowedPeers: [publicKeyToDID(generateKeyPair().publicKey)] });
    await expect(svc.pin(priv)).rejects.toThrow(PinNotPermitted);
    await expect(svc.pin(shared)).rejects.toThrow(/SHARED_B2B blocks are never pinned/);
    expect(log).not.toHaveBeenCalled();
  });

  it("a block with no recorded class counts as PRIVATE", async () => {
    const data = bytes(8, 8);
    const cid = CID.createV1(raw.code, await sha256.digest(data));
    await store.helia.blockstore.put(cid, data);
    await expect(createFilecoinPinService({ store }).pin(cid)).rejects.toThrow(/PRIVATE/);
  });

  it("a block made private after it was public is refused from then on", async () => {
    const cid = await putClassifiedBlock(store, bytes(9), { class: "PUBLIC" });
    const svc = createFilecoinPinService({ store });
    expect((await svc.pin(cid)).status).toBe("PinPending");
    setBlockClass(store, cid, { class: "PRIVATE" });
    await expect(svc.pin(cid)).rejects.toThrow(PinNotPermitted);
  });

  it("a PUBLIC class with no block stored is refused", async () => {
    const cid = CID.createV1(raw.code, await sha256.digest(bytes(10, 10)));
    store.db.prepare("INSERT INTO block_classes (cid, class, allowedPeers) VALUES (?, 'PUBLIC', '[]')").run(cid.toString());
    await expect(createFilecoinPinService({ store }).pin(cid)).rejects.toThrow(/not stored/);
  });
});

describe("swapping in a real service", () => {
  it("the backend is called for a PUBLIC block, and its answer is returned", async () => {
    const backend: FilecoinPinService = { pin: vi.fn(async (c: CID) => ({ status: "PinPending" as const, cid: c.toString() })) };
    const cid = await putClassifiedBlock(store, bytes(11), { class: "PUBLIC" });
    expect(await createFilecoinPinService({ store, backend }).pin(cid)).toEqual({ status: "PinPending", cid: cid.toString() });
    expect(backend.pin).toHaveBeenCalledTimes(1);
  });

  it("the backend is never reached for a block that may not be pinned", async () => {
    const backend: FilecoinPinService = { pin: vi.fn() };
    const cid = await putClassifiedBlock(store, bytes(12), { class: "PRIVATE" });
    await expect(createFilecoinPinService({ store, backend }).pin(cid)).rejects.toThrow(PinNotPermitted);
    expect(backend.pin).not.toHaveBeenCalled();
  });
});
