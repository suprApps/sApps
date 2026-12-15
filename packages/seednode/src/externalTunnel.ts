/**
 * Tunnel watcher for a cloudflared that runs as its OWN Windows service (sapps-seednode-tunnel), not as a child of the Seednode.
 *
 * Why: when cloudflared is the Seednode's child, every Seednode crash kills the tunnel, and the next start asks Cloudflare for a new
 * quick tunnel (new name, 13-23 s, and a rate limit of about 20 per IP). As a separate service the tunnel and its name survive a crash.
 *
 * It does not start or stop anything. It reads cloudflared's local metrics endpoint (`GET /quicktunnel` -> `{"hostname":"x.trycloudflare.com"}`,
 * on a fixed 127.0.0.1 port), checks that the public name reaches this Seednode, and reports the same `TunnelStatus` as `TunnelSupervisor`.
 * Reasons: no answer from the metrics port = the tunnel service is not running (cannot_start when Windows has no such service, else exited,
 * or what the tunnel's log says: rate_limited, no_internet); no name yet = starting; a name that does not reach the Seednode = not_answering.
 * A new Seednode start finds the name already there, so one public check is all it takes to be "up".
 * No secret is involved. Only the last error line (200 chars) of the tunnel's log is kept.
 *
 * shortcut: it never restarts the tunnel service itself (the Seednode has no right to). WinSW restarts a crashed cloudflared; a tunnel that is
 * running but unreachable shows as not_answering until it recovers. Upgrade when the health bot can run a restart command.
 */
import { execFile } from "node:child_process";
import { closeSync, openSync, readSync, statSync } from "node:fs";
import { classifyLine, defaultCheck, defaultDnsReady, parseQuickTunnelHost, tunnelAddress, type CheckFn, type DnsReadyFn, type TunnelReason, type TunnelStatus } from "./tunnel.js";

/** Reads `{"hostname":...}` from cloudflared's metrics: the host, "none" (answers, no name yet) or "down" (no answer). */
export type MetricsFn = (port: number, timeoutMs: number) => Promise<{ host: string } | "none" | "down">;
/** State of the tunnel's Windows service. */
export type ServiceStateFn = (name: string) => Promise<"running" | "stopped" | "missing" | "unknown">;

export type ExternalTunnelOptions = {
  /** cloudflared's `--metrics 127.0.0.1:<port>`. */
  metricsPort: number;
  /** Windows service name of the tunnel, for the "does it exist / is it running" reason. Optional. */
  serviceName?: string;
  /** The tunnel service's own log (WinSW writes cloudflared's output there). Read only to find why it is down. Optional. */
  logFile?: string;
  onAddress?: (address: string | null, host: string | null) => void;
  onChange?: (status: TunnelStatus) => void;
  metrics?: MetricsFn;
  serviceState?: ServiceStateFn;
  check?: CheckFn;
  dnsReady?: DnsReadyFn;
  readLog?: (file: string) => string;
  now?: () => Date;
  /** Tests shrink these. */
  pollIntervalMs?: number;
  checkTimeoutMs?: number;
  /** Consecutive failed public checks that mean down. Default 2. */
  failuresToDown?: number;
  /** How long a tunnel that does not answer yet may be "starting" before it is "down". Default 60 s: after a reboot the network and the tunnel can take that long. */
  graceMs?: number;
  /** How long a new name may wait for public DNS before the check runs anyway (public resolvers blocked). Default 60 s, counted from when the name appeared. */
  dnsWaitMs?: number;
};

export const defaultMetrics: MetricsFn = async (port, timeoutMs) => {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/quicktunnel`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return "none";
    const body = (await res.json()) as { hostname?: unknown };
    const host = typeof body.hostname === "string" ? parseQuickTunnelHost(`https://${body.hostname}`) : null;
    return host ? { host } : "none";
  } catch (e) {
    // A refused connection or a timeout means nobody listens. A reply that is not JSON means something answers but has no name.
    return e instanceof SyntaxError ? "none" : "down";
  }
};

export const defaultServiceState: ServiceStateFn = (name) =>
  new Promise((ok) => {
    if (process.platform !== "win32" || !/^[A-Za-z0-9._-]{1,80}$/.test(name)) return ok("unknown");
    execFile("sc.exe", ["query", name], { shell: false, windowsHide: true, timeout: 5_000 }, (err, out) => {
      if (/RUNNING/.test(out)) return ok("running");
      if (/STOPPED|STOP_PENDING/.test(out)) return ok("stopped");
      ok(err && /1060/.test(`${out}${(err as NodeJS.ErrnoException).code ?? ""}`) ? "missing" : "unknown");
    });
  });

/** The last 8 KB of a file as text, or "" when it cannot be read. */
export function tailFile(file: string, bytes = 8_192): string {
  try {
    const size = statSync(file).size;
    const fd = openSync(file, "r");
    try {
      const buf = Buffer.alloc(Math.min(size, bytes));
      readSync(fd, buf, 0, buf.length, Math.max(0, size - buf.length));
      return buf.toString("utf8");
    } finally { closeSync(fd); }
  } catch { return ""; }
}

export class ExternalTunnelWatcher {
  private readonly o: ExternalTunnelOptions;
  private status: TunnelStatus;
  private timer: NodeJS.Timeout | null = null;
  private stopped = true;
  private busy = false;
  private startedAt = 0;
  private misses = 0;
  /** When the current name first appeared (ms). */
  private hostSeenAt = 0;
  /** The name seen at the last poll, and the one that passed the public check. */
  private seenHost: string | null = null;
  private verifiedHost: string | null = null;

  constructor(options: ExternalTunnelOptions) {
    this.o = options;
    this.status = { state: "starting", host: null, address: null, changedAt: this.now().toISOString(), lastError: null, starts: 0, reason: null, nextAttemptAt: null };
  }

  private now(): Date { return (this.o.now ?? (() => new Date()))(); }
  getStatus(): TunnelStatus { return { ...this.status }; }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.startedAt = Date.now();
    void this.poll();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  private set(patch: Partial<TunnelStatus>): void {
    const before = this.status;
    const next = { ...before, ...patch };
    if (next.state !== before.state || next.host !== before.host) next.changedAt = this.now().toISOString();
    this.status = next;
    if (next.state !== before.state || next.host !== before.host || next.lastError !== before.lastError || next.address !== before.address || next.reason !== before.reason) {
      if (next.address !== before.address) this.o.onAddress?.(next.address, next.host);
      this.o.onChange?.(this.getStatus());
    }
  }

  private grace(): number { return this.o.graceMs ?? 60_000; }

  /** Down for a real reason, except "no internet" in the first minute after start: the network is probably not up yet, so it stays "starting". */
  private problem(reason: TunnelReason, line: string): void {
    if (reason === "no_internet" && Date.now() - this.startedAt < this.grace()) return this.set({ state: "starting", address: null, reason, lastError: null });
    this.down(reason, line);
  }

  private schedule(): void {
    if (this.stopped) return;
    this.timer = setTimeout(() => void this.poll(), this.o.pollIntervalMs ?? 2_000);
  }

  /** What the tunnel's log says is wrong, or null. Only the newest matching line counts. */
  private logReason(): { reason: TunnelReason; line: string } | null {
    if (!this.o.logFile) return null;
    const lines = (this.o.readLog ?? tailFile)(this.o.logFile).split(/\r?\n/).reverse();
    for (const l of lines) {
      if (parseQuickTunnelHost(l)) return null; // a name was given after the last problem: it is fine now
      const reason = classifyLine(l);
      if (reason) return { reason, line: l.replace(/\s+/g, " ").trim().slice(0, 200) };
    }
    return null;
  }

  private async poll(): Promise<void> {
    if (this.stopped || this.busy) return;
    this.busy = true;
    try {
      const m = await (this.o.metrics ?? defaultMetrics)(this.o.metricsPort, 1_500);
      if (this.stopped) return;
      if (m === "down") return await this.metricsDown();
      if (m === "none") {
        this.seenHost = null;
        const why = this.logReason();
        if (why) this.problem(why.reason, why.line);
        else this.set({ state: "starting", address: null, reason: null, lastError: null });
        return;
      }
      await this.hostKnown(m.host);
    } finally {
      this.busy = false;
      this.schedule();
    }
  }

  private down(reason: TunnelReason, lastError: string): void {
    this.set({ state: "down", address: null, reason, lastError });
  }

  private async metricsDown(): Promise<void> {
    const wasUp = this.verifiedHost !== null;
    this.seenHost = null;
    this.verifiedHost = null;
    this.misses = 0;
    const svc = this.o.serviceName ? await (this.o.serviceState ?? defaultServiceState)(this.o.serviceName) : "unknown";
    if (this.stopped) return;
    if (svc === "missing") return this.down("cannot_start", "The tunnel service is not installed.");
    const why = this.logReason();
    // A tunnel that was up and is gone now, or whose service is stopped, is down at once (the first poll after it died: within about 2-4 s).
    if (why && !wasUp) return this.problem(why.reason, why.line);
    // Boot grace stays for a tunnel that was never up (the service may still be starting).
    if (wasUp) return this.down(why?.reason ?? "exited", (svc as string) === "stopped" ? "The tunnel service is stopped." : "The tunnel does not answer.");
    // The service may just be starting (a reboot, or a restart after a crash): give it a moment before saying down.
    if (Date.now() - this.startedAt < this.grace()) return this.set({ state: "starting", address: null, reason: null });
    this.down("exited", svc === "stopped" ? "The tunnel service is stopped." : "The tunnel does not answer.");
  }

  private async hostKnown(host: string): Promise<void> {
    const changed = host !== this.seenHost;
    if (changed) this.hostSeenAt = Date.now();
    this.seenHost = host;
    if (this.verifiedHost !== host) {
      // A name we have not checked yet (first look, or the tunnel got a new one). Public DNS first: a new name takes seconds to appear.
      this.set({ host, state: "starting", address: null, reason: null });
      if (changed) this.set({ starts: this.status.starts + 1 });
      // Counted from when THIS name appeared, not from the Seednode start: a restarted tunnel gets a new name long after the Seednode began.
      const ready = (await (this.o.dnsReady ?? defaultDnsReady)(host)) || Date.now() - this.hostSeenAt > (this.o.dnsWaitMs ?? 60_000);
      if (this.stopped || !ready) return;
      if (!(await (this.o.check ?? defaultCheck)(host, this.o.checkTimeoutMs ?? 3_000))) {
        if (!this.stopped && Date.now() - this.hostSeenAt > this.grace()) this.down("not_answering", "The public address did not answer.");
        return;
      }
      if (this.stopped) return;
      this.verifiedHost = host;
      this.misses = 0;
      return this.set({ host, state: "up", address: tunnelAddress(host), reason: null, lastError: null });
    }
    if (await (this.o.check ?? defaultCheck)(host, this.o.checkTimeoutMs ?? 3_000)) {
      this.misses = 0;
      if (this.status.state !== "up") this.set({ host, state: "up", address: tunnelAddress(host), reason: null, lastError: null });
    } else if (++this.misses >= (this.o.failuresToDown ?? 2) && !this.stopped) {
      this.down("not_answering", "The public address stopped answering.");
      this.verifiedHost = null; // check it from scratch when it comes back
    }
  }
}
