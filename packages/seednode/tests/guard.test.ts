// Start guard: a Seednode that cannot start stays up in problem mode and the status files say why, in plain words.
import { createServer } from "node:net";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { InvalidNodeLimits, InvalidRelayLimits, createKey } from "@sapps/p2p-core";
import { classifyStartupError, runGuarded } from "../src/guard.js";
import { InvalidSeednodeConfig } from "../src/run.js";
import { InvalidSeatLimits } from "../src/registry.js";
import { SeednodeBadPassphrase, startSeednode } from "../src/seednode.js";

const dirs: string[] = [];
afterEach(() => { while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true }); });
const dir = () => { const d = mkdtempSync(join(tmpdir(), "sapps-guard-")); dirs.push(d); return d; };

describe("classifyStartupError", () => {
  it("names the four problems", () => {
    expect(classifyStartupError(new SeednodeBadPassphrase())).toBe("bad_passphrase");
    expect(classifyStartupError(Object.assign(new Error("listen EADDRINUSE: address already in use 127.0.0.1:4100"), { code: "EADDRINUSE" }))).toBe("port_busy");
    expect(classifyStartupError(new Error("The operation failed: address already in use"))).toBe("port_busy");
    expect(classifyStartupError(new InvalidSeednodeConfig("limits.maxConnections: too small"))).toBe("bad_settings");
    expect(classifyStartupError(new InvalidNodeLimits("x"))).toBe("bad_settings");
    expect(classifyStartupError(new InvalidRelayLimits("x"))).toBe("bad_settings");
    expect(classifyStartupError(new InvalidSeatLimits("x"))).toBe("bad_settings");
    expect(classifyStartupError(new Error("boom"))).toBe("other");
  });
});

describe("runGuarded", () => {
  const target = (d: string) => () => ({ name: "shop", port: 0, statusFile: join(d, "status", "health.json") });

  it("bad passphrase: stays up, writes a red page with the fix, never the passphrase", async () => {
    const d = dir();
    const keystoreDir = join(d, "keys");
    createKey("shop", { keystoreDir, passphrase: "the right passphrase 123" });
    const logs: string[] = [];
    const g = await runGuarded({
      version: "0.1.5", target: target(d), log: (l) => logs.push(l),
      start: () => startSeednode({
        seednodeId: "shop", dataDir: join(d, "data"), keystoreDir, passphrase: "a WRONG passphrase 456", network: { listenAddrs: ["/ip4/127.0.0.1/tcp/0"], bootstrapPeers: [], iceServers: [], seednodeEndpoints: [], dhtMode: "server",
          natTimeouts: { stunMs: 100, turnMs: 100, seednodeMs: 100 }, bootstrapTimeoutMs: 100, reconnectIntervalMs: 1000, dhtQueryTimeoutMs: 1000, peerCacheTTLHours: 72, outboundRetry: { initialDelayMs: 5000, maxDelayMs: 3_600_000, maxAttempts: 48 } } }),
    });
    try {
      expect(g.problem).toBe("bad_passphrase");
      const page = readFileSync(join(d, "status", "status.html"), "utf8");
      expect(page).toContain("Your Seednode needs help");
      expect(page.toLowerCase()).toContain("type your passphrase again");
      expect(JSON.parse(readFileSync(join(d, "status", "health.json"), "utf8")).problem).toBe("bad_passphrase");
      const all = page + logs.join("\n") + readFileSync(join(d, "status", "health.json"), "utf8");
      expect(all).not.toContain("WRONG");
      expect(all).not.toContain("the right passphrase");
    } finally { await g.stop(); }
  });

  it("port busy: stays up, shows red, and starts by itself once the port is free", async () => {
    const d = dir();
    const blocker = createServer();
    await new Promise<void>((ok) => blocker.listen(0, "127.0.0.1", ok));
    const port = (blocker.address() as { port: number }).port;
    let free = false;
    let started = false;
    const g = await runGuarded({
      version: "0.1.5", target: target(d), retryMs: 50, onStarted: () => { started = true; },
      start: async () => {
        if (!free) throw Object.assign(new Error(`listen EADDRINUSE: address already in use 127.0.0.1:${port}`), { code: "EADDRINUSE" });
        return { stop: async () => {} };
      },
    });
    try {
      expect(g.problem).toBe("port_busy");
      expect(readFileSync(join(d, "status", "status.html"), "utf8").toLowerCase()).toContain("another program");
      free = true;
      const t = Date.now();
      while (!started && Date.now() - t < 3_000) await new Promise((r) => setTimeout(r, 20));
      expect(started).toBe(true);
      expect(g.problem).toBeNull();
    } finally {
      await g.stop();
      await new Promise<void>((ok) => blocker.close(() => ok()));
    }
  });

  it("bad settings: red, not retried", async () => {
    const d = dir();
    let tries = 0;
    const g = await runGuarded({ version: "0.1.5", target: target(d), retryMs: 20, start: async () => { tries++; throw new InvalidSeednodeConfig("limits.maxConnections: too small"); } });
    await new Promise((r) => setTimeout(r, 150));
    try {
      expect(tries).toBe(1);
      expect(readFileSync(join(d, "status", "status.html"), "utf8")).toContain("not allowed");
    } finally { await g.stop(); }
  });
});
