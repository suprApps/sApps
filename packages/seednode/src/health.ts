/**
 * Local health report for the "Is it working?" check. Two read-only outputs of the same JSON:
 *   - GET http://127.0.0.1:<port>/health   (loopback only; a request with another Host header is refused)
 *   - a status file, rewritten on every change (atomic rename), for a reader that finds the service stopped
 * The JSON holds the Seednode id, version, tunnel state, public address and times. It holds no key, passphrase or path.
 * The same report is also shown as a plain-words page (statusPage.ts): GET http://127.0.0.1:<port>/ and the file status.html next to the status file.
 */
import { createServer, type Server } from "node:http";
import { connect } from "node:net";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { TunnelStatus } from "./tunnel.js";
import { renderStatusPage } from "./statusPage.js";

/** Why the Seednode could not start (it then runs in a small "problem" mode that only shows the status page). */
export type StartupProblem = "bad_passphrase" | "port_busy" | "bad_settings" | "other";

export type HealthReport = {
  /** "ok" = the Seednode runs and its public address is up; "down" = the tunnel is down; "starting" = not verified yet; "stopped" = the Seednode was stopped (file only). */
  overall: "ok" | "down" | "starting" | "stopped" | "problem";
  seednodeDid: string;
  version: string;
  /** Full dialable address with the peer id while up, else null. */
  address: string | null;
  /** The join code for this address (public, no secret), or null while there is no public address. */
  joinCode: string | null;
  tunnel: TunnelStatus | null;
  updatedAt: string;
  /** The Seednode name (not secret). */
  name: string;
  /** Set when the Seednode could not start; null while it runs. */
  problem: StartupProblem | null;
  /** Can this computer reach the internet? null = not checked (not needed while the public address is up). */
  internet: boolean | null;
  /** The status page port is taken by another program. */
  healthPortBusy: boolean;
  /** The owner gave their own public address (no tunnel of ours runs). Not checked from outside: the page says so. */
  ownAddress?: boolean;
};

/** `port` is null when the endpoint could not listen (port busy): the status file still works, and the Seednode keeps running. */
export type HealthServer = { readonly port: number | null; readonly listenError: string | null; update(): void; stop(): Promise<void> };

export function buildReport(base: { did: string; version: string; addr: string | null; tunnel: TunnelStatus | null; joinCode?: string | null; name?: string; problem?: StartupProblem | null; internet?: boolean | null; healthPortBusy?: boolean; ownAddress?: boolean }, now: Date): HealthReport {
  const overall = base.problem ? "problem" : !base.tunnel ? "ok" : base.tunnel.state === "up" ? "ok" : base.tunnel.state === "down" ? "down" : "starting";
  return {
    overall, seednodeDid: base.did, version: base.version, address: base.addr, joinCode: base.joinCode ?? null, tunnel: base.tunnel, updatedAt: now.toISOString(),
    name: base.name ?? "", problem: base.problem ?? null, internet: base.internet ?? null, healthPortBusy: base.healthPortBusy ?? false, ownAddress: base.ownAddress ?? false,
  };
}

/** True when this computer can open a connection to a public address (1.1.1.1 or 8.8.8.8 on 443) within `timeoutMs`. */
export function probeInternet(timeoutMs = 2_000): Promise<boolean> {
  const one = (host: string) => new Promise<boolean>((ok) => {
    const s = connect({ host, port: 443 });
    const end = (v: boolean) => { s.destroy(); ok(v); };
    s.setTimeout(timeoutMs, () => end(false));
    s.once("connect", () => end(true));
    s.once("error", () => end(false));
  });
  return Promise.all([one("1.1.1.1"), one("8.8.8.8")]).then((r) => r.some(Boolean));
}

/** Name of the plain page file, written next to the status file. */
export const STATUS_PAGE_FILE = "status.html";
/** How often the status files are rewritten even when nothing changed, so a reader can tell a stopped Seednode from a quiet one. */
export const HEARTBEAT_MS = 5_000;

/** status.html next to the status file: the same page, for a reader that cannot reach the port (busy) or finds the service stopped. */
function writePage(statusFile: string, report: HealthReport): void {
  const file = join(dirname(statusFile), STATUS_PAGE_FILE);
  writeFileSync(`${file}.tmp`, renderStatusPage(report));
  renameSync(`${file}.tmp`, file);
}

/** connection-code.txt next to the status file: the one line a customer copies. Left as it was while there is no address (the last code is the best known). */
export const CONNECTION_CODE_FILE = "connection-code.txt";
function writeCodeFile(statusFile: string, joinCode: string | null): void {
  if (!joinCode) return;
  const file = join(dirname(statusFile), CONNECTION_CODE_FILE);
  writeFileSync(`${file}.tmp`, `${joinCode}\r\n`);
  renameSync(`${file}.tmp`, file);
}

export async function startHealth(opts: { port: number; statusFile?: string | undefined; report: () => HealthReport; heartbeatMs?: number }): Promise<HealthServer> {
  const writeFile = () => {
    if (!opts.statusFile) return;
    try {
      const report = opts.report();
      mkdirSync(dirname(opts.statusFile), { recursive: true });
      writeFileSync(`${opts.statusFile}.tmp`, JSON.stringify(report) + "\n");
      renameSync(`${opts.statusFile}.tmp`, opts.statusFile);
      writePage(opts.statusFile, report);
      writeCodeFile(opts.statusFile, report.joinCode);
    } catch { /* the endpoint still answers; a file that cannot be written must not stop the Seednode */ }
  };
  let port = opts.port;
  const server: Server = createServer((req, res) => {
    const host = (req.headers.host ?? "").toLowerCase();
    const hostOk = host === `127.0.0.1:${port}` || host === `localhost:${port}`;
    if (req.method !== "GET" || !hostOk || (req.url !== "/health" && req.url !== "/")) {
      res.writeHead(404).end();
      return;
    }
    if (req.url === "/") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'", "x-content-type-options": "nosniff" })
        .end(renderStatusPage(opts.report()));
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
  const beat = opts.statusFile ? setInterval(writeFile, opts.heartbeatMs ?? HEARTBEAT_MS) : null;
  beat?.unref();
  return {
    port: listenError ? null : port,
    listenError,
    update: writeFile,
    stop: () => new Promise<void>((ok) => {
      if (beat) clearInterval(beat);
      const last = opts.report();
      const report = { ...last, overall: "stopped" as const, address: null, joinCode: null, tunnel: last.tunnel ? { ...last.tunnel, state: "down" as const, address: null } : null };
      const done = () => {
        if (opts.statusFile) {
          try { writeFileSync(`${opts.statusFile}.tmp`, JSON.stringify(report) + "\n"); renameSync(`${opts.statusFile}.tmp`, opts.statusFile); writePage(opts.statusFile, report); } catch { /* best effort */ }
        }
        ok();
      };
      if (listenError) return done();
      server.close(() => done());
      server.closeAllConnections();
    }),
  };
}
