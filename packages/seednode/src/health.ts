/**
 * Local health report for the "Is it working?" check. Two read-only outputs of the same JSON:
 *   - GET http://127.0.0.1:<port>/health   (loopback only; a request with another Host header is refused)
 *   - a status file, rewritten on every change (atomic rename), for a reader that finds the service stopped
 * The JSON holds the Seednode id, version, tunnel state, public address and times. It holds no key, passphrase or path.
 */
import { createServer, type Server } from "node:http";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { TunnelStatus } from "./tunnel.js";

export type HealthReport = {
  /** "ok" = the Seednode runs and its public address is up; "down" = the tunnel is down; "starting" = not verified yet; "stopped" = the Seednode was stopped (file only). */
  overall: "ok" | "down" | "starting" | "stopped";
  seednodeDid: string;
  version: string;
  /** Full dialable address with the peer id while up, else null. */
  address: string | null;
  tunnel: TunnelStatus | null;
  updatedAt: string;
};

/** `port` is null when the endpoint could not listen (port busy): the status file still works, and the Seednode keeps running. */
export type HealthServer = { readonly port: number | null; readonly listenError: string | null; update(): void; stop(): Promise<void> };

export function buildReport(base: { did: string; version: string; addr: string | null; tunnel: TunnelStatus | null }, now: Date): HealthReport {
  const overall = !base.tunnel ? "ok" : base.tunnel.state === "up" ? "ok" : base.tunnel.state === "down" ? "down" : "starting";
  return { overall, seednodeDid: base.did, version: base.version, address: base.addr, tunnel: base.tunnel, updatedAt: now.toISOString() };
}

export async function startHealth(opts: { port: number; statusFile?: string | undefined; report: () => HealthReport }): Promise<HealthServer> {
  const writeFile = () => {
    if (!opts.statusFile) return;
    try {
      mkdirSync(dirname(opts.statusFile), { recursive: true });
      writeFileSync(`${opts.statusFile}.tmp`, JSON.stringify(opts.report()) + "\n");
      renameSync(`${opts.statusFile}.tmp`, opts.statusFile);
    } catch { /* the endpoint still answers; a file that cannot be written must not stop the Seednode */ }
  };
  let port = opts.port;
  const server: Server = createServer((req, res) => {
    const host = (req.headers.host ?? "").toLowerCase();
    if (req.method !== "GET" || req.url !== "/health" || !(host === `127.0.0.1:${port}` || host === `localhost:${port}`)) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify(opts.report()));
  });
  const listenError = await new Promise<string | null>((ok) => {
    server.once("error", (e: NodeJS.ErrnoException) => ok(e.code ?? "listen error"));
    server.listen(opts.port, "127.0.0.1", () => ok(null));
  });
  port = listenError ? 0 : (server.address() as { port: number }).port;
  writeFile();
  return {
    port: listenError ? null : port,
    listenError,
    update: writeFile,
    stop: () => new Promise<void>((ok) => {
      const last = opts.report();
      const report = { ...last, overall: "stopped" as const, address: null, tunnel: last.tunnel ? { ...last.tunnel, state: "down" as const, address: null } : null };
      const done = () => {
        if (opts.statusFile) {
          try { writeFileSync(`${opts.statusFile}.tmp`, JSON.stringify(report) + "\n"); renameSync(`${opts.statusFile}.tmp`, opts.statusFile); } catch { /* best effort */ }
        }
        ok();
      };
      if (listenError) return done();
      server.close(() => done());
      server.closeAllConnections();
    }),
  };
}
