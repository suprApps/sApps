// TASK-P2P-040: the browser target bundles with no Node-only code, and the Node target still
// bundles for Node. Bundled in memory with esbuild; nothing is written to disk.
import { describe, expect, it } from "vitest";
import path from "node:path";
import { build, type Metafile } from "esbuild";

const ROOT = path.resolve(__dirname, "..");
const NODE_ONLY = /better-sqlite3|blockstore-fs|datastore-fs|@libp2p[\\/]tcp|^node:|[\\/]keystore\.ts$|[\\/]dispatch\.ts$|[\\/]outboundQueue\.ts$/;

async function bundle(entry: string, platform: "browser" | "node", external: string[] = []): Promise<Metafile> {
  const result = await build({
    entryPoints: [path.join(ROOT, entry)],
    bundle: true,
    write: false,
    metafile: true,
    platform,
    format: "esm",
    logLevel: "silent",
    external,
    // Workspace package resolves to source, as in the tests.
    alias: { "@sapps/shared-schemas": path.resolve(ROOT, "../shared-schemas/src/index.ts") },
  });
  return result.metafile;
}

describe("dual-target build", () => {
  it("browser entry: bundles for the browser with no Node-only module", async () => {
    const meta = await bundle("src/browser.ts", "browser");
    const inputs = Object.keys(meta.inputs);
    expect(inputs.length).toBeGreaterThan(3);
    expect(inputs.filter((i) => NODE_ONLY.test(i))).toEqual([]);
  }, 60_000);

  it("the check bites: the full entry cannot be bundled for the browser", async () => {
    await expect(bundle("src/index.ts", "browser")).rejects.toThrow();
  }, 60_000);

  it("node entry: bundles for Node (native and libp2p packages left external)", async () => {
    const meta = await bundle("src/index.ts", "node", ["better-sqlite3", "@libp2p/*", "libp2p", "helia", "blockstore-*", "datastore-*", "@chainsafe/*"]);
    const inputs = Object.keys(meta.inputs);
    expect(inputs.some((i) => i.endsWith(path.join("src", "core.ts")) || i.endsWith("src/core.ts"))).toBe(true);
  }, 60_000);
});
