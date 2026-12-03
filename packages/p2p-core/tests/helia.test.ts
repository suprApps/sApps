// TASK-P2P-020: Helia block storage on the file system (Node).
import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, rmSync, readdirSync, existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Helia } from "helia";
import { CID } from "multiformats/cid";
import * as raw from "multiformats/codecs/raw";
import { sha256 } from "multiformats/hashes/sha2";
import { initHelia, closeHelia, putBlock, getBlock, hasBlock, InvalidStorageConfig } from "../src/storage/helia.js";

const dirs: string[] = [];
const open: Helia[] = [];
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), "sapps-helia-"));
  dirs.push(d);
  return d;
};
const start = async (dir: string) => {
  const h = await initHelia("node", dir);
  open.push(h);
  return h;
};
afterEach(async () => {
  await Promise.all(open.splice(0).map((h) => closeHelia(h)));
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const bytes = (...n: number[]) => Uint8Array.from(n);

describe("Helia block storage (blockstore-fs)", () => {
  it("stores a block and reads it back by CID with identical content", async () => {
    const h = await start(tmp());
    const data = new TextEncoder().encode("a purchase order, as bytes");
    const cid = await putBlock(h, data);
    expect(await hasBlock(h, cid)).toBe(true);
    expect(await getBlock(h, cid)).toEqual(data);
  });

  it("the CID is the SHA-256 of the bytes: equal bytes, equal CID; different bytes, different CID", async () => {
    const h = await start(tmp());
    const a = await putBlock(h, bytes(1, 2, 3));
    expect((await putBlock(h, bytes(1, 2, 3))).equals(a)).toBe(true);
    expect((await putBlock(h, bytes(1, 2, 4))).equals(a)).toBe(false);
    expect(a.code).toBe(raw.code);
    expect(a.multihash.code).toBe(sha256.code);
    expect(a.multihash.digest).toEqual((await sha256.digest(bytes(1, 2, 3))).digest);
  });

  it("an empty block and a large block both round-trip", async () => {
    const h = await start(tmp());
    const big = new Uint8Array(200_000).map((_, i) => i % 251);
    expect(await getBlock(h, await putBlock(h, new Uint8Array(0)))).toEqual(new Uint8Array(0));
    expect(await getBlock(h, await putBlock(h, big))).toEqual(big);
  }, 30_000);

  it("blocks are on disk: they survive a restart on the same folder", async () => {
    const dir = tmp();
    const first = await start(dir);
    const cid = await putBlock(first, bytes(9, 9, 9));
    await closeHelia(first);
    open.length = 0;

    const second = await start(dir);
    expect(await hasBlock(second, cid)).toBe(true);
    expect(await getBlock(second, cid)).toEqual(bytes(9, 9, 9));
    expect(existsSync(join(dir, "blocks"))).toBe(true);
    expect(readdirSync(join(dir, "blocks")).length).toBeGreaterThan(0);
  });

  it("a different folder is a different store", async () => {
    const a = await start(tmp());
    const b = await start(tmp());
    const cid = await putBlock(a, bytes(5));
    expect(await hasBlock(b, cid)).toBe(false);
  });

  it("a CID that was never stored is reported absent, and reading it fails", async () => {
    const h = await start(tmp());
    const missing = CID.createV1(raw.code, await sha256.digest(bytes(42, 42)));
    expect(await hasBlock(h, missing)).toBe(false);
    await expect(getBlock(h, missing)).rejects.toThrow();
  });

  it("a block that was changed on disk is refused on read", async () => {
    const dir = tmp();
    const h = await start(dir);
    const cid = await putBlock(h, bytes(1, 1, 1));
    const files = (function walk(d: string): string[] {
      return readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(d, e.name)) : [join(d, e.name)]));
    })(join(dir, "blocks"));
    expect(files).toHaveLength(1);
    writeFileSync(files[0]!, bytes(2, 2, 2)); // a corrupt disk, or someone editing the folder
    await expect(getBlock(h, cid)).rejects.toThrow(/does not match/);
  });

  it("stopping twice is harmless", async () => {
    const h = await start(tmp());
    await closeHelia(h);
    await expect(closeHelia(h)).resolves.toBeUndefined();
    open.length = 0;
  });
});

describe("storage config", () => {
  it("needs a path and a known environment", async () => {
    await expect(initHelia("node", "")).rejects.toThrow(InvalidStorageConfig);
    await expect(initHelia("node", "   ")).rejects.toThrow(InvalidStorageConfig);
    await expect(initHelia("cloud" as never, "x")).rejects.toThrow(/unknown environment/);
  });

  it("creates the folder when it is missing", async () => {
    const base = join(tmp(), "deep", "new");
    const h = await start(base);
    await putBlock(h, bytes(1));
    expect(existsSync(join(base, "blocks"))).toBe(true);
  });

  it("the Node path never touches IndexedDB", async () => {
    expect((globalThis as { indexedDB?: unknown }).indexedDB).toBeUndefined();
    const h = await start(tmp());
    await putBlock(h, bytes(1));
  });
});
