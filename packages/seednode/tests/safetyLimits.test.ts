// The abuse limits cannot be switched off by a settings file: 0, off, negative and absurd values are refused with an error, never accepted.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { InvalidSeednodeConfig, loadSeednodeConfig } from "../src/run.js";
import { NodeLimitsSchema, RelayLimitsSchema } from "@sapps/p2p-core";
import { SeatLimitsSchema } from "../src/registry.js";

const base = {
  seednodeId: "shop", dataDir: "d", keystoreDir: "k",
  network: { listenAddrs: ["/ip4/127.0.0.1/tcp/0"], bootstrapPeers: [], iceServers: [], seednodeEndpoints: [], dhtMode: "server",
    natTimeouts: { stunMs: 100, turnMs: 100, seednodeMs: 100 }, bootstrapTimeoutMs: 100, reconnectIntervalMs: 1000, dhtQueryTimeoutMs: 1000, peerCacheTTLHours: 72,
    outboundRetry: { initialDelayMs: 5000, maxDelayMs: 3_600_000, maxAttempts: 48 } },
};
function load(extra: Record<string, unknown>): unknown {
  const d = mkdtempSync(join(tmpdir(), "sapps-cfg-"));
  try {
    const f = join(d, "seednode.json");
    writeFileSync(f, JSON.stringify({ ...base, ...extra }));
    return loadSeednodeConfig(f);
  } finally { rmSync(d, { recursive: true, force: true }); }
}

const bad: Array<[string, Record<string, unknown>]> = [
  ["connections 0", { limits: { maxConnections: 0 } }],
  ["connections off", { limits: { maxConnections: false } }],
  ["connections negative", { limits: { maxConnections: -1 } }],
  ["connections absurd", { limits: { maxConnections: 1e12 } }],
  ["connections Infinity as text", { limits: { maxConnections: "Infinity" } }],
  ["streams 0", { limits: { streams: { b2b: { maxInbound: 0 } } } }],
  ["streams absurd", { limits: { streams: { b2b: { maxInbound: 1_000_000 } } } }],
  ["request rate 0", { limits: { rate: { b2b: { burst: 0 } } } }],
  ["relay data 0", { relay: { dataLimitBytes: 0 } }],
  ["relay data absurd", { relay: { dataLimitBytes: 1e15 } }],
  ["relay slots 0", { relay: { maxReservations: 0 } }],
  ["seat grants 0", { seats: { maxSeatsPerHub: 0 } }],
  ["seat grant rate absurd", { seats: { globalGrantsPerSec: 1e9 } }],
  ["a made-up switch", { limits: { disabled: true } }],
  ["limits turned off as a whole", { limits: false }],
];

describe("limits cannot be turned off by accident", () => {
  it.each(bad)("refuses: %s", (_n, extra) => {
    expect(() => load(extra)).toThrow(InvalidSeednodeConfig);
  });

  it("the refusal is plain and holds no secret", () => {
    try { load({ limits: { maxConnections: 0 } }); expect.unreachable(); } catch (e) { expect(String((e as Error).message)).toMatch(/^InvalidSeednodeConfig: limits\.maxConnections/); }
  });

  it("a config with no limit fields gets the safe defaults, and the defaults are real caps", () => {
    const c = load({}) as { limits?: unknown; relay?: unknown; seats?: unknown };
    expect(c.limits).toBeUndefined();
    expect(NodeLimitsSchema.parse(c.limits ?? {})).toMatchObject({ maxConnections: 300, maxConnectionsPerPeer: 8 });
    expect(RelayLimitsSchema.parse(c.relay ?? {})).toMatchObject({ maxReservations: 64, dataLimitBytes: 2 * 1024 * 1024 });
    expect(SeatLimitsSchema.parse(c.seats ?? {})).toMatchObject({ maxSeatsPerHub: 100, maxSeatsTotal: 100_000 });
  });
});
