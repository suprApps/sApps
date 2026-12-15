// A killed tunnel service must show as down within 15 s, with the real poll interval, even in the first minute after the Seednode started.
import { describe, expect, it } from "vitest";
import { ExternalTunnelWatcher } from "../src/externalTunnel.js";

describe("killed tunnel", () => {
  it("turns down within 15 s (real poll timing), and says why", async () => {
    let alive = true;
    const w = new ExternalTunnelWatcher({
      metricsPort: 1, serviceName: "sapps-seednode-tunnel",
      metrics: async () => (alive ? { host: "quiet-fox-1234.trycloudflare.com" } : "down"),
      serviceState: async () => (alive ? "running" : "stopped"),
      check: async () => true, dnsReady: async () => true,
    });
    w.start();
    try {
      const t0 = Date.now();
      while (w.getStatus().state !== "up") { if (Date.now() - t0 > 10_000) throw new Error("never up"); await new Promise((r) => setTimeout(r, 50)); }
      alive = false;
      const killed = Date.now();
      while (w.getStatus().state !== "down") { if (Date.now() - killed > 15_000) throw new Error("not down within 15 s"); await new Promise((r) => setTimeout(r, 50)); }
      expect(Date.now() - killed).toBeLessThan(15_000);
      expect(w.getStatus()).toMatchObject({ state: "down", reason: "exited", address: null });
    } finally { await w.stop(); }
  }, 30_000);
});
