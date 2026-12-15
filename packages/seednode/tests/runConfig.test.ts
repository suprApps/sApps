// Command line and config-file reading: argument errors, relative paths resolved against the config file, bad input refused.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { classifyStartupError } from "../src/guard.js";
import { InvalidSeednodeConfig, loadSeednodeConfig, parseSeednodeArgs, runSeednode } from "../src/run.js";

const dirs: string[] = [];
afterEach(() => { while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true }); });
const write = (obj: unknown | string): string => {
  const d = mkdtempSync(join(tmpdir(), "sapps-runcfg-"));
  dirs.push(d);
  const f = join(d, "c.json");
  writeFileSync(f, typeof obj === "string" ? obj : JSON.stringify(obj));
  return f;
};
const base = { seednodeId: "s1", dataDir: "data", keystoreDir: "ks", network: {
  listenAddrs: ["/ip4/127.0.0.1/tcp/0/ws"], bootstrapPeers: [], iceServers: [], seednodeEndpoints: [], dhtMode: "server",
  natTimeouts: { stunMs: 1_500, turnMs: 300, seednodeMs: 300 }, bootstrapTimeoutMs: 300, reconnectIntervalMs: 150,
  dhtQueryTimeoutMs: 1_000, peerCacheTTLHours: 72, outboundRetry: { initialDelayMs: 5_000, maxDelayMs: 3_600_000, maxAttempts: 48 },
} };

describe("parseSeednodeArgs", () => {
  it("reads --config and ignores a bare --", () => {
    expect(parseSeednodeArgs(["--", "--config", "a.json"])).toEqual({ configPath: "a.json" });
  });
  it("refuses a missing path, a missing flag, and a flag in place of the path", () => {
    expect(() => parseSeednodeArgs([])).toThrow(/usage/);
    expect(() => parseSeednodeArgs(["--config"])).toThrow(/usage/);
    expect(() => parseSeednodeArgs(["--config", "--other"])).toThrow(/usage/);
  });
});

describe("loadSeednodeConfig", () => {
  it("refuses a file that is not JSON, naming the path but not the content", () => {
    const f = write("{ not json TOPSECRET");
    expect(() => loadSeednodeConfig(f)).toThrow(/cannot read JSON/);
    expect(() => loadSeednodeConfig(f)).not.toThrow(/TOPSECRET/);
    expect(() => loadSeednodeConfig(join(tmpdir(), "sapps-no-such-config.json"))).toThrow(InvalidSeednodeConfig);
  });
  it("names the first bad field, and an unknown field is refused", () => {
    expect(() => loadSeednodeConfig(write({ ...base, seednodeId: "bad id!" }))).toThrow(/seednodeId/);
    expect(() => loadSeednodeConfig(write({ ...base, extra: 1 }))).toThrow(InvalidSeednodeConfig);
    expect(() => loadSeednodeConfig(write([]))).toThrow(InvalidSeednodeConfig);
  });
  it("resolves tls, service-tunnel log and health status paths against the config file, keeps absolute ones", () => {
    const abs = resolve(tmpdir(), "abs-status.json");
    const f = write({ ...base, tls: { certPath: "c.pem", keyPath: "k.pem" }, announceHost: "seed.example.com",
      tunnel: { mode: "service", metricsPort: 20241, logFile: "cf.log" }, health: { port: 0, statusFile: abs } });
    const c = loadSeednodeConfig(f);
    const dir = resolve(f, "..");
    expect(c.dataDir).toBe(join(dir, "data"));
    expect(c.tls).toEqual({ certPath: join(dir, "c.pem"), keyPath: join(dir, "k.pem") });
    expect(c.tunnel).toMatchObject({ mode: "service", logFile: join(dir, "cf.log") });
    expect(c.health).toEqual({ port: 0, statusFile: abs });
    expect(isAbsolute(c.keystoreDir)).toBe(true);
  });
  it("keeps a health block with no status file and a service tunnel with no log file as they are", () => {
    const c = loadSeednodeConfig(write({ ...base, tunnel: { mode: "service", metricsPort: 20241 }, health: { port: 4300 } }));
    expect(c.health).toEqual({ port: 4300 });
    expect(c.tunnel).toEqual({ mode: "service", metricsPort: 20241 });
  });
});

describe("runSeednode refusals", () => {
  it("needs the passphrase variable", async () => {
    await expect(runSeednode(loadSeednodeConfig(write(base)), {})).rejects.toThrow(/SAPPS_KS_PASS/);
  });
  it("a quick tunnel without a cloudflared path is refused, and that counts as a settings problem", async () => {
    const cfg = loadSeednodeConfig(write({ ...base, tunnel: { mode: "quick" } }));
    const err = await runSeednode(cfg, { SAPPS_KS_PASS: "x" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(InvalidSeednodeConfig);
    expect(classifyStartupError(err)).toBe("bad_settings");
  });
});

describe("classifyStartupError odd inputs", () => {
  it("falls back to 'other' for null, undefined, strings and objects without a message", () => {
    expect(classifyStartupError(null)).toBe("other");
    expect(classifyStartupError(undefined)).toBe("other");
    expect(classifyStartupError("boom")).toBe("other");
    expect(classifyStartupError({})).toBe("other");
  });
  it("matches a limits or config error by its message when the class name is lost", () => {
    expect(classifyStartupError(new Error("InvalidSomethingLimits: too big"))).toBe("bad_settings");
  });
});
