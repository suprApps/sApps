/**
 * Quick-tunnel supervisor: gives the Seednode a public https address with no account, no domain and no router ports.
 *
 * It runs `cloudflared tunnel --url http://127.0.0.1:<port>` as a child of the Seednode, reads the assigned
 * `https://<name>.trycloudflare.com` from its output, checks that the public name really reaches this Seednode, and then
 * reports the address. The name changes on every cloudflared start, so each new name is reported again (`onAddress`).
 *
 * State is "starting" | "up" | "down". It turns "down" at once when cloudflared exits, and within `checkIntervalMs * 2 + checkTimeoutMs`
 * (about 11 s with the defaults) when the public name stops answering. cloudflared is restarted with a growing delay.
 * No secret is involved: a quick tunnel has none, and nothing from cloudflared's output is kept except the last error line (200 chars).
 *
 * shortcut: quick tunnels carry no uptime promise from Cloudflare and the name changes per start; fine for getting started.
 * Upgrade to a named tunnel or a sApps-run stable name when a stable address matters.
 */
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { Resolver } from "node:dns/promises";
import { request as httpsRequest } from "node:https";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export type TunnelState = "starting" | "up" | "down";

export type TunnelStatus = {
  state: TunnelState;
  /** Public host such as `quiet-fox-1234.trycloudflare.com`, or null before the first one is verified. Kept while down, as the last known one. */
  host: string | null;
  /** `/dns4/<host>/tcp/443/tls/ws` (no peer id) while up, else null. */
  address: string | null;
  /** ISO time of the last change of `state` or `host`. */
  changedAt: string;
  /** Short plain reason for the last failure, or null. */
  lastError: string | null;
  /** How many times cloudflared was started. */
  starts: number;
  /** Why it is down, for the "Is it working?" check; null while starting or up. */
  reason: TunnelReason | null;
  /** ISO time of the next cloudflared start while down and waiting to retry, else null. */
  nextAttemptAt: string | null;
};

/**
 * rate_limited: Cloudflare refused a new quick tunnel (HTTP 429); no_internet: cloudflared could not resolve or reach Cloudflare;
 * cannot_start: cloudflared.exe did not start; exited: it stopped for another reason; not_answering: the public name does not reach this Seednode.
 */
export type TunnelReason = "rate_limited" | "no_internet" | "cannot_start" | "exited" | "not_answering";

/** The reason a cloudflared output line points at, or null. */
export function classifyLine(line: string): TunnelReason | null {
  if (/status 429|Too Many Requests/i.test(line)) return "rate_limited";
  if (/no such host|lookup .* (?:i\/o timeout|server misbehaving)|network is unreachable|dial tcp .*(?:refused|timeout)|failed to dial/i.test(line)) return "no_internet";
  return null;
}

export type ChildLike = {
  pid?: number | undefined;
  stdout: { on(ev: "data", cb: (chunk: Buffer | string) => void): unknown } | null;
  stderr: { on(ev: "data", cb: (chunk: Buffer | string) => void): unknown } | null;
  on(ev: "exit", cb: (code: number | null) => void): unknown;
  on(ev: "error", cb: (err: Error) => void): unknown;
  kill(): boolean;
};
export type SpawnFn = (file: string, args: string[]) => ChildLike;
/** Resolves true when `https://<host>/` answers like this Seednode (through the tunnel). */
export type CheckFn = (host: string, timeoutMs: number) => Promise<boolean>;
/** Resolves true once public DNS knows `host`. */
export type DnsReadyFn = (host: string) => Promise<boolean>;

export type TunnelOptions = {
  /** Full path of cloudflared.exe. */
  cloudflaredPath: string;
  /** The Seednode's local plain-ws port (127.0.0.1). */
  localPort: number;
  onAddress?: (address: string | null, host: string | null) => void;
  onChange?: (status: TunnelStatus) => void;
  /** Reported for the log. Never gets secrets. */
  onLog?: (line: string) => void;
  spawnFn?: SpawnFn;
  check?: CheckFn;
  dnsReady?: DnsReadyFn;
  now?: () => Date;
  /** Seconds-level knobs; tests shrink them. */
  checkIntervalMs?: number;
  checkTimeoutMs?: number;
  /** Consecutive failed checks that mean down. Default 2. */
  failuresToDown?: number;
  /** Give up on a new name that never answers, and restart cloudflared. Default 60 s. */
  verifyDeadlineMs?: number;
  backoffMs?: { initial: number; max: number };
  /** Wait after a 429 before asking Cloudflare again. Default RATE_LIMIT_WAIT_MS. */
  rateLimitWaitMs?: number;
  /**
   * cloudflared's own settings file, written by the supervisor. It must be passed: without --config cloudflared reads
   * %USERPROFILE%\.cloudflared\config.yml, and a named tunnel's ingress there (ending in http_status:404) silently
   * replaces the quick tunnel's --url, so every request gets 404. Default: none (only for tests with a fake child).
   */
  configFile?: string;
  /** The pid file lets the next start remove a cloudflared left behind by a crashed Seednode. */
  pidFile?: string;
};

const URL_RE = /https:\/\/([a-z0-9][a-z0-9-]{0,62})\.trycloudflare\.com\b/i;

/** The assigned quick-tunnel host from one line of cloudflared output, or null. `api.trycloudflare.com` (Cloudflare's own API) is not one. */
export function parseQuickTunnelHost(text: string): string | null {
  const m = URL_RE.exec(text);
  if (!m || m[1]!.toLowerCase() === "api") return null;
  return `${m[1]!.toLowerCase()}.trycloudflare.com`;
}

/** Fixed arguments. Only the port (a number) and the supervisor's own settings file vary. */
export function cloudflaredArgs(localPort: number, configFile?: string): string[] {
  return ["tunnel", ...(configFile ? ["--config", configFile] : []), "--no-autoupdate", "--url", `http://127.0.0.1:${localPort}`];
}

/** The whole settings file: no ingress, no credentials, so the quick tunnel's --url is the only route. */
export const QUICK_TUNNEL_CONFIG = "# Written by the sApps Seednode for its quick tunnel. Do not add ingress rules here.\nno-autoupdate: true\n";

/** Delay before restart number `attempt` (1 = first): initial, 2x, 4x ... up to max. */
export function backoffDelay(attempt: number, initial = 1_000, max = 30_000): number {
  return Math.min(max, initial * 2 ** Math.max(0, attempt - 1));
}

/** Wait after Cloudflare answered 429 to a quick-tunnel request. */
export const RATE_LIMIT_WAIT_MS = 120_000;

export const tunnelAddress = (host: string): string => `/dns4/${host}/tcp/443/tls/ws`;

/**
 * A new name takes a few seconds to appear in DNS. Asking the PC's own resolver too early gets a "no such name" answer that
 * Windows and home routers keep for minutes, so the self-check (and any dial from this PC) would fail long after the name works.
 * So first ask public resolvers directly; only then use the normal path.
 */
/** The IPv4 addresses public resolvers (1.1.1.1, 8.8.8.8) give for `host`, or [] when they do not know it yet. Never uses the PC's own resolver or its cache. */
export type PublicResolveFn = (host: string) => Promise<string[]>;
export const resolvePublic: PublicResolveFn = async (host) => {
  const r = new Resolver({ timeout: 2_000, tries: 1 });
  r.setServers(["1.1.1.1", "8.8.8.8"]);
  try { return await r.resolve4(host); } catch { return []; }
};

export const defaultDnsReady: DnsReadyFn = async (host) => (await resolvePublic(host)).length > 0;

/**
 * The Seednode's WebSocket listener (@libp2p/websockets 10) answers a plain GET with 400 "Only WebSocket connections are supported": that is the
 * "ws-only reply" this looks for. Cloudflare itself answers 404 while a new name is not routed yet, 530 when the tunnel
 * is gone and 502 when the Seednode is down, each with a page body, so none of those count as up.
 */
export const SEEDNODE_GET_REPLY = "Only WebSocket connections are supported";
export const isSeednodeReply = (status: number, body: string): boolean => status === 400 && body.trim() === SEEDNODE_GET_REPLY;

type HttpLike = { request: typeof httpsRequest };

/**
 * GET https://<host>/ but connect to `ip` (from public DNS) instead of asking the PC's resolver. TLS name and Host header stay `host`.
 * Why: the PC's resolver may have cached "no such name" from before the name was published, for up to 15 minutes.
 * `mod` and `port` are for tests (plain http on a local port).
 */
export function checkVia(host: string, ip: string, timeoutMs: number, mod: HttpLike = { request: httpsRequest }, port = 443): Promise<boolean> {
  return new Promise((ok) => {
    const req = mod.request(
      {
        host, port, path: "/", method: "GET", headers: { connection: "close" }, timeout: timeoutMs,
        lookup: ((_h: string, o: { all?: boolean }, cb: (...a: unknown[]) => void) => (o?.all ? cb(null, [{ address: ip, family: 4 }]) : cb(null, ip, 4))) as never,
      },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (c: string) => { if (body.length < 4_096) body += c; });
        res.on("end", () => ok(isSeednodeReply(res.statusCode ?? 0, body.slice(0, 4_096))));
        res.on("error", () => ok(false));
      },
    );
    req.on("timeout", () => req.destroy());
    req.on("error", () => ok(false));
    req.end();
  });
}

/** The public check: through the publicly resolved IP when public DNS knows the name, else the normal path (the OS resolver). */
export const makeCheck = (resolve: PublicResolveFn, via: typeof checkVia = checkVia): CheckFn => async (host, timeoutMs) => {
  const ip = (await resolve(host))[0];
  if (ip) return via(host, ip, timeoutMs);
  try {
    const res = await fetch(`https://${host}/`, { signal: AbortSignal.timeout(timeoutMs), redirect: "manual", headers: { connection: "close" } });
    return isSeednodeReply(res.status, (await res.text()).slice(0, 4_096));
  } catch {
    return false;
  }
};

export const defaultCheck: CheckFn = makeCheck(resolvePublic);

const defaultSpawn: SpawnFn = (file, args) =>
  spawn(file, args, {
    shell: false, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
    // Only what cloudflared needs. The passphrase and every other variable of the Seednode stay out.
    env: Object.fromEntries(["SystemRoot", "PATH", "TEMP", "TMP", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "ProgramData", "HOME"].flatMap((k) => (process.env[k] ? [[k, process.env[k]!]] : []))),
  }) as ChildProcess as unknown as ChildLike;

export class TunnelSupervisor {
  private readonly o: Required<Pick<TunnelOptions, "checkIntervalMs" | "checkTimeoutMs" | "failuresToDown" | "verifyDeadlineMs" | "backoffMs" | "rateLimitWaitMs">> & TunnelOptions;
  private status: TunnelStatus;
  private child: ChildLike | null = null;
  private generation = 0;
  private restarts = 0;
  private upSince = 0;
  private timer: NodeJS.Timeout | null = null;
  private checkTimer: NodeJS.Timeout | null = null;
  private stopped = true;
  /** The reason the current cloudflared's output pointed at; used when it exits. */
  private pendingReason: TunnelReason | null = null;

  constructor(options: TunnelOptions) {
    this.o = { checkIntervalMs: 4_000, checkTimeoutMs: 3_000, failuresToDown: 2, verifyDeadlineMs: 60_000, backoffMs: { initial: 1_000, max: 30_000 }, rateLimitWaitMs: RATE_LIMIT_WAIT_MS, ...options };
    this.status = { state: "starting", host: null, address: null, changedAt: this.now().toISOString(), lastError: null, starts: 0, reason: null, nextAttemptAt: null };
  }

  private now(): Date { return (this.o.now ?? (() => new Date()))(); }
  getStatus(): TunnelStatus { return { ...this.status }; }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    if (this.o.configFile) {
      try { mkdirSync(dirname(this.o.configFile), { recursive: true }); writeFileSync(this.o.configFile, QUICK_TUNNEL_CONFIG); } catch { /* launch reports the failure */ }
    }
    this.killStale();
    this.launch();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.generation++;
    if (this.timer) clearTimeout(this.timer);
    if (this.checkTimer) clearTimeout(this.checkTimer);
    this.timer = this.checkTimer = null;
    this.child?.kill();
    this.child = null;
    this.removePid();
  }

  private set(patch: Partial<TunnelStatus>): void {
    const before = this.status;
    const next = { ...before, ...patch };
    if (next.state !== before.state || next.host !== before.host) next.changedAt = this.now().toISOString();
    this.status = next;
    if (next.state !== before.state || next.host !== before.host || next.lastError !== before.lastError || next.address !== before.address || next.reason !== before.reason || next.nextAttemptAt !== before.nextAttemptAt) {
      if (next.address !== before.address) this.o.onAddress?.(next.address, next.host);
      this.o.onChange?.(this.getStatus());
    }
  }

  private launch(): void {
    if (this.stopped) return;
    const gen = ++this.generation;
    let child: ChildLike;
    try {
      child = (this.o.spawnFn ?? defaultSpawn)(this.o.cloudflaredPath, cloudflaredArgs(this.o.localPort, this.o.configFile));
    } catch {
      this.set({ state: "down", address: null, reason: "cannot_start", lastError: "The tunnel program could not be started." });
      return this.scheduleRestart(gen);
    }
    this.child = child;
    this.pendingReason = null;
    this.set({ state: "starting", address: null, lastError: null, reason: null, nextAttemptAt: null, starts: this.status.starts + 1 });
    this.writePid(child.pid);
    const live = () => gen === this.generation && !this.stopped;
    let buf = "";
    let announcedHost: string | null = null;
    const onData = (chunk: Buffer | string) => {
      if (!live()) return;
      buf = (buf + chunk.toString()).slice(-4_096);
      let nl: number;
      while ((nl = buf.search(/\r?\n/)) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(buf.indexOf("\n", nl) + 1);
        this.handleLine(line, gen, (h) => { announcedHost = h; });
      }
      if (!announcedHost) { // a URL can arrive without a final newline
        const h = parseQuickTunnelHost(buf);
        if (h) { buf = ""; this.handleLine(`https://${h}`, gen, (x) => { announcedHost = x; }); }
      }
    };
    child.stdout?.on("data", onData);
    child.stderr?.on("data", onData);
    child.on("error", () => {
      if (!live()) return;
      this.pendingReason = "cannot_start";
      this.onChildGone(gen, "The tunnel program could not be started.");
    });
    child.on("exit", (code) => {
      if (!live()) return;
      this.onChildGone(gen, `The tunnel program stopped (exit ${code ?? "signal"}).`);
    });
  }

  private lastLine(line: string): void {
    const t = line.replace(/\s+/g, " ").trim();
    const reason = classifyLine(t);
    if (reason) this.pendingReason = reason;
    if (/\bERR\b|failed|error/i.test(t)) this.set({ lastError: t.slice(0, 200) });
  }

  private handleLine(line: string, gen: number, setHost: (h: string) => void): void {
    this.o.onLog?.(line.slice(0, 300));
    const host = parseQuickTunnelHost(line);
    if (!host) return this.lastLine(line);
    setHost(host);
    this.set({ host, address: null, state: "starting" });
    void this.verify(gen, host);
  }

  /** Poll the public name until it answers like this Seednode. A name that never does gets cloudflared restarted. */
  private async verify(gen: number, host: string): Promise<void> {
    const started = Date.now();
    const check = this.o.check ?? defaultCheck;
    const dnsReady = this.o.dnsReady ?? defaultDnsReady;
    let dnsSeen = false;
    const step = async (): Promise<void> => {
      if (gen !== this.generation || this.stopped) return;
      // shortcut: when public DNS (1.1.1.1 / 8.8.8.8) is blocked, go on after 20 s and accept the slower path.
      if (!dnsSeen) dnsSeen = (await dnsReady(host)) || Date.now() - started > 20_000;
      if (gen !== this.generation || this.stopped) return;
      const ok = dnsSeen && (await check(host, this.o.checkTimeoutMs));
      if (gen !== this.generation || this.stopped) return;
      if (ok) {
        this.upSince = Date.now();
        this.set({ state: "up", address: tunnelAddress(host), lastError: null, reason: null });
        return this.watch(gen, host);
      }
      if (Date.now() - started > this.o.verifyDeadlineMs) {
        this.set({ state: "down", address: null, reason: "not_answering", lastError: "The public address did not answer in time." });
        this.pendingReason = "not_answering";
        this.child?.kill();
        return;
      }
      this.checkTimer = setTimeout(() => void step(), 1_000);
    };
    await step();
  }

  /** While up: re-check on a timer; `failuresToDown` misses in a row turn the state to down. */
  private watch(gen: number, host: string, misses = 0): void {
    this.checkTimer = setTimeout(() => {
      void (async () => {
        if (gen !== this.generation || this.stopped) return;
        const ok = await (this.o.check ?? defaultCheck)(host, this.o.checkTimeoutMs);
        if (gen !== this.generation || this.stopped) return;
        if (ok) return this.watch(gen, host, 0);
        if (misses + 1 >= this.o.failuresToDown) {
          this.set({ state: "down", address: null, reason: "not_answering", lastError: "The public address stopped answering." });
          this.pendingReason = "not_answering";
          this.child?.kill(); // its exit starts the restart
          return;
        }
        this.watch(gen, host, misses + 1);
      })();
    }, this.o.checkIntervalMs);
  }

  private onChildGone(gen: number, why: string): void {
    if (this.checkTimer) clearTimeout(this.checkTimer);
    this.checkTimer = null;
    this.child = null;
    this.removePid();
    this.set({ state: "down", address: null, reason: this.pendingReason ?? "exited", lastError: this.status.lastError ?? why });
    this.scheduleRestart(gen);
  }

  private scheduleRestart(gen: number): void {
    if (gen !== this.generation || this.stopped) return;
    // A tunnel that held for a minute starts the backoff over.
    if (this.upSince && Date.now() - this.upSince > 60_000) this.restarts = 0;
    this.upSince = 0;
    // Cloudflare limits how often quick tunnels may be made (HTTP 429). Asking again soon only extends the wait.
    const delay = Math.max(backoffDelay(++this.restarts, this.o.backoffMs.initial, this.o.backoffMs.max), this.status.reason === "rate_limited" ? this.o.rateLimitWaitMs : 0);
    this.set({ nextAttemptAt: new Date(this.now().getTime() + delay).toISOString() });
    this.timer = setTimeout(() => { this.timer = null; this.launch(); }, delay);
  }

  private writePid(pid: number | undefined): void {
    if (!this.o.pidFile || !pid) return;
    try { mkdirSync(dirname(this.o.pidFile), { recursive: true }); writeFileSync(this.o.pidFile, String(pid)); } catch { /* best effort */ }
  }
  private removePid(): void {
    if (this.o.pidFile) rmSync(this.o.pidFile, { force: true });
  }
  /** A crashed Seednode leaves its cloudflared running. Kill it, but only when that pid is still a cloudflared. */
  private killStale(): void {
    if (!this.o.pidFile || process.platform !== "win32") return;
    let pid = 0;
    try { pid = Number(readFileSync(this.o.pidFile, "utf8").trim()); } catch { return; }
    this.removePid();
    if (!Number.isInteger(pid) || pid <= 0) return;
    execFile("tasklist", ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"], { shell: false, windowsHide: true, timeout: 10_000 }, (err, out) => {
      if (!err && /"cloudflared\.exe"/i.test(out)) execFile("taskkill", ["/PID", String(pid), "/F"], { shell: false, windowsHide: true }, () => {});
    });
  }
}
