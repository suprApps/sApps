/**
 * The host agent's hands: start / stop / restart an OS service. Node only; never imported by the browser entry.
 *
 * `control.ts` knows no process code (a test enforces it). This module is what a host injects as the
 * `LifecycleExecutor`. Rules:
 *  - `execFile` with `shell: false`. No shell parses anything.
 *  - The program is one fixed path (`sc.exe` or `systemctl`). The arguments are built here from a fixed verb
 *    allowlist and a unit name that came from the host's own config, never from the request.
 *  - A command names a logical service ("hub"); the config maps it to the OS unit ("sapps-hub"). A name that
 *    is not in the map is refused before any process runs.
 *  - Restart = stop, wait for STOPPED, start, wait for RUNNING. It returns once the service is RUNNING.
 */
import { execFile } from "node:child_process";
import { win32 } from "node:path";
import type { LifecycleExecutor } from "../network/control.js";

export type RunResult = { code: number; stdout: string };
/** Runs one program. Injected so tests never start a process. */
export type CommandRunner = (file: string, args: readonly string[]) => Promise<RunResult>;

export type ServiceState = "running" | "stopped" | "other";
export type ServiceVerb = "start" | "stop" | "restart";

/** What a platform must offer. `issue` sends the verb; `state` reads the current state. */
export interface ServiceBackend {
  state(unit: string): Promise<ServiceState>;
  issue(verb: ServiceVerb, unit: string): Promise<void>;
}

export class ServiceExecutorError extends Error {
  constructor(readonly code: "unknown_service" | "bad_unit" | "command_failed" | "timeout", detail: string) {
    super(`ServiceExecutorError(${code}): ${detail}`);
    this.name = "ServiceExecutorError";
  }
}

/** Real runner. `shell: false` is the point of this line; do not change it. */
export const execFileRunner: CommandRunner = (file, args) =>
  new Promise((resolve) => {
    execFile(file, [...args], { shell: false, windowsHide: true, timeout: 15_000, maxBuffer: 64 * 1024, encoding: "utf8" }, (error, stdout) => {
      const code = error === null ? 0 : typeof (error as { code?: unknown }).code === "number" ? (error as { code: number }).code : 1;
      resolve({ code, stdout: String(stdout) });
    });
  });

/** A plain unit name: no leading dash or slash (an option for the program), no spaces, no shell characters. */
const UNIT = /^[A-Za-z0-9][A-Za-z0-9@._-]{0,127}$/;
const LOGICAL = /^[a-z0-9][a-z0-9._-]{0,63}$/;

// Windows: sc.exe ───────────────────────────────────────────────────────────

const SC_ALREADY_STOPPED = 1062;
const SC_ALREADY_RUNNING = 1056;

export function windowsBackend(runner: CommandRunner, systemRoot: string = process.env.SystemRoot ?? "C:\\Windows"): ServiceBackend {
  const sc = win32.join(systemRoot, "System32", "sc.exe");
  return {
    async state(unit) {
      const r = await runner(sc, ["query", unit]);
      if (r.code !== 0) throw new ServiceExecutorError("command_failed", `sc query exited ${r.code}`);
      const s = /STATE\s*:\s*\d+\s+([A-Z_]+)/.exec(r.stdout)?.[1];
      return s === "RUNNING" ? "running" : s === "STOPPED" ? "stopped" : "other";
    },
    async issue(verb, unit) {
      if (verb === "restart") throw new ServiceExecutorError("command_failed", "restart is stop then start");
      const r = await runner(sc, [verb, unit]);
      const benign = verb === "stop" ? SC_ALREADY_STOPPED : SC_ALREADY_RUNNING;
      if (r.code !== 0 && r.code !== benign) throw new ServiceExecutorError("command_failed", `sc ${verb} exited ${r.code}`);
    },
  };
}

// Linux: systemctl ──────────────────────────────────────────────────────────

export function systemdBackend(runner: CommandRunner, systemctl = "/usr/bin/systemctl"): ServiceBackend {
  return {
    async state(unit) {
      const r = await runner(systemctl, ["is-active", unit]); // exits non-zero for inactive units: read the word
      const s = r.stdout.trim();
      return s === "active" ? "running" : s === "inactive" || s === "failed" ? "stopped" : "other";
    },
    async issue(verb, unit) {
      const r = await runner(systemctl, [verb, unit]);
      if (r.code !== 0) throw new ServiceExecutorError("command_failed", `systemctl ${verb} exited ${r.code}`);
    },
  };
}

// The executor ──────────────────────────────────────────────────────────────

export type ServiceExecutorOptions = {
  /** logical name -> OS unit. The only names a command can reach. */
  services: Readonly<Record<string, string>>;
  /** How long to wait for STOPPED and, separately, for RUNNING. Default 15 s each. */
  timeoutMs?: number;
  pollMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
};

export function createServiceExecutor(backend: ServiceBackend, opts: ServiceExecutorOptions): LifecycleExecutor {
  const entries = Object.entries(opts.services);
  if (entries.length === 0 || entries.length > 32 || !entries.every(([k, v]) => LOGICAL.test(k) && UNIT.test(v))) {
    throw new ServiceExecutorError("bad_unit", "services must map plain logical names to plain unit names");
  }
  const map = new Map(entries);
  const timeoutMs = opts.timeoutMs ?? 15_000;
  const pollMs = opts.pollMs ?? 250;
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));

  const unitOf = (name: string): string => {
    const unit = map.get(name);
    if (unit === undefined) throw new ServiceExecutorError("unknown_service", "not a configured service");
    return unit;
  };
  const waitFor = async (unit: string, want: ServiceState): Promise<void> => {
    const deadline = now() + timeoutMs;
    for (;;) {
      if ((await backend.state(unit)) === want) return;
      if (now() >= deadline) throw new ServiceExecutorError("timeout", `${unit} is not ${want} after ${timeoutMs} ms`);
      await sleep(pollMs);
    }
  };
  const stop = async (unit: string) => {
    if ((await backend.state(unit)) !== "stopped") await backend.issue("stop", unit);
    await waitFor(unit, "stopped");
  };
  const start = async (unit: string) => {
    if ((await backend.state(unit)) !== "running") await backend.issue("start", unit);
    await waitFor(unit, "running");
  };
  return {
    start: async (name) => start(unitOf(name)),
    stop: async (name) => stop(unitOf(name)),
    restart: async (name) => {
      const unit = unitOf(name);
      await stop(unit);
      await start(unit);
    },
  };
}

/**
 * Answer first, act after. The Hub and the Seednode carry the very link the command came over, so a restart
 * can cut it before the reply is sent. This wrapper returns at once and runs the real executor `delayMs` later;
 * the outcome goes to `onResult`. A name that is not configured still fails now, before the reply.
 *
 * shortcut: the reply means "accepted", not "done"; the controller must check health itself. Upgrade: none planned.
 */
export function detached(inner: LifecycleExecutor, knows: (name: string) => boolean, opts: { delayMs?: number; onResult: (r: { command: ServiceVerb; service: string; ok: boolean; error?: string }) => void }): LifecycleExecutor {
  const delayMs = opts.delayMs ?? 400;
  const later = (command: ServiceVerb) => async (service: string): Promise<void> => {
    if (!knows(service)) throw new ServiceExecutorError("unknown_service", "not a configured service");
    const t = setTimeout(() => {
      inner[command](service).then(
        () => opts.onResult({ command, service, ok: true }),
        (e: unknown) => opts.onResult({ command, service, ok: false, error: e instanceof Error ? e.message : String(e) }),
      );
    }, delayMs);
    t.unref?.();
  };
  return { start: later("start"), stop: later("stop"), restart: later("restart") };
}
