// The service executor with a fake runner: fixed program, fixed verbs, only configured names, bounded waits. No process is started.
import { describe, expect, it } from "vitest";
import {
  createServiceExecutor, detached, ServiceExecutorError, systemdBackend, windowsBackend, type CommandRunner,
} from "../src/host/serviceExecutor.js";

const SC = "C:\\Windows\\System32\\sc.exe";
const query = (state: string) => `SERVICE_NAME: x\n        TYPE               : 10  WIN32_OWN_PROCESS\n        STATE              : ${state === "RUNNING" ? 4 : state === "STOPPED" ? 1 : 3}  ${state}\n`;

/** A fake sc.exe: tracks one service. `stopLag`/`startLag` = number of queries before the state flips. */
function fakeSc(opts: { stopLag?: number; startLag?: number; neverStops?: boolean; stopExit?: number } = {}) {
  const calls: Array<{ file: string; args: string[] }> = [];
  let state = "RUNNING";
  let pending: { to: string; left: number } | null = null;
  const runner: CommandRunner = async (file, args) => {
    calls.push({ file, args: [...args] });
    const [verb] = args;
    if (verb === "query") {
      if (pending && pending.left-- <= 0) { state = pending.to; pending = null; }
      return { code: 0, stdout: query(pending ? (state === "RUNNING" ? "STOP_PENDING" : "START_PENDING") : state) };
    }
    if (verb === "stop") {
      if (opts.stopExit) return { code: opts.stopExit, stdout: "" };
      if (!opts.neverStops) pending = { to: "STOPPED", left: opts.stopLag ?? 0 };
      return { code: 0, stdout: "" };
    }
    if (verb === "start") { pending = { to: "RUNNING", left: opts.startLag ?? 0 }; return { code: 0, stdout: "" }; }
    return { code: 1, stdout: "" };
  };
  return { runner, calls };
}

const clock = () => {
  let t = 0;
  return { now: () => t, sleep: async (ms: number) => { t += ms; } };
};

describe("Windows service executor", () => {
  it("restart = stop, wait STOPPED, start, wait RUNNING; only sc.exe with query/stop/start and the mapped name", async () => {
    const f = fakeSc({ stopLag: 2, startLag: 2 });
    const ex = createServiceExecutor(windowsBackend(f.runner, "C:\\Windows"), { services: { hub: "sapps-hub" }, ...clock() });
    await ex.restart("hub");
    expect(f.calls.every((c) => c.file === SC && c.args[1] === "sapps-hub" && c.args.length === 2)).toBe(true);
    const verbs = f.calls.map((c) => c.args[0]).filter((v) => v !== "query");
    expect(verbs).toEqual(["stop", "start"]);
    // the last call proved RUNNING; start came only after a STOPPED query
    expect(f.calls.at(-1)!.args[0]).toBe("query");
  });

  it("refuses a name that is not in the map before any process runs", async () => {
    const f = fakeSc();
    const ex = createServiceExecutor(windowsBackend(f.runner, "C:\\Windows"), { services: { hub: "sapps-hub" }, ...clock() });
    for (const bad of ["seednode", "sapps-hub", "hub; calc", "../hub", "", "HUB"]) {
      await expect(ex.restart(bad), bad).rejects.toMatchObject({ code: "unknown_service" });
      await expect(ex.stop(bad)).rejects.toBeInstanceOf(ServiceExecutorError);
    }
    expect(f.calls).toHaveLength(0);
  });

  it("refuses a config that maps to a unit name with spaces, a leading dash or slash, or shell characters", () => {
    const b = windowsBackend(fakeSc().runner);
    for (const unit of ["-k", "/c", "a b", "a;b", "a&b", "a|b", "a\"b", "", "x".repeat(200)]) {
      expect(() => createServiceExecutor(b, { services: { hub: unit } }), unit).toThrow(ServiceExecutorError);
    }
    expect(() => createServiceExecutor(b, { services: { "Bad Name": "ok" } })).toThrow(ServiceExecutorError);
    expect(() => createServiceExecutor(b, { services: {} })).toThrow(ServiceExecutorError);
  });

  it("times out when the service never stops, and never starts it", async () => {
    const f = fakeSc({ neverStops: true });
    const ex = createServiceExecutor(windowsBackend(f.runner, "C:\\Windows"), { services: { hub: "sapps-hub" }, timeoutMs: 2_000, pollMs: 500, ...clock() });
    await expect(ex.restart("hub")).rejects.toMatchObject({ code: "timeout" });
    expect(f.calls.some((c) => c.args[0] === "start")).toBe(false);
  });

  it("times out when it never comes back RUNNING", async () => {
    const f = fakeSc({ startLag: 1_000_000 });
    const ex = createServiceExecutor(windowsBackend(f.runner, "C:\\Windows"), { services: { hub: "sapps-hub" }, timeoutMs: 2_000, pollMs: 500, ...clock() });
    await expect(ex.restart("hub")).rejects.toMatchObject({ code: "timeout" });
  });

  it("a failing sc.exe is an error; already-stopped (1062) is not", async () => {
    const bad = fakeSc({ stopExit: 5 });
    const ex = createServiceExecutor(windowsBackend(bad.runner, "C:\\Windows"), { services: { hub: "sapps-hub" }, ...clock() });
    await expect(ex.stop("hub")).rejects.toMatchObject({ code: "command_failed" });
    const ok = fakeSc({ stopExit: 1062, neverStops: true });
    const ex2 = createServiceExecutor({ ...windowsBackend(ok.runner, "C:\\Windows") }, { services: { hub: "sapps-hub" }, timeoutMs: 1_000, ...clock() });
    await expect(ex2.stop("hub")).rejects.toMatchObject({ code: "timeout" }); // 1062 accepted; the wait then decides
  });

  it("start and stop are no-ops when already in the wanted state", async () => {
    const f = fakeSc();
    const ex = createServiceExecutor(windowsBackend(f.runner, "C:\\Windows"), { services: { hub: "sapps-hub" }, ...clock() });
    await ex.start("hub");
    expect(f.calls.map((c) => c.args[0])).toEqual(["query", "query"]);
  });
});

describe("systemd service executor", () => {
  it("restart = stop, wait inactive, start, wait active, through systemctl only", async () => {
    const calls: string[][] = [];
    let active = true;
    const runner: CommandRunner = async (file, args) => {
      expect(file).toBe("/usr/bin/systemctl");
      calls.push([...args]);
      if (args[0] === "is-active") return { code: active ? 0 : 3, stdout: active ? "active\n" : "inactive\n" };
      active = args[0] === "start";
      return { code: 0, stdout: "" };
    };
    const ex = createServiceExecutor(systemdBackend(runner), { services: { seednode: "sapps-seednode.service" }, ...clock() });
    await ex.restart("seednode");
    expect(calls.filter((c) => c[0] !== "is-active")).toEqual([["stop", "sapps-seednode.service"], ["start", "sapps-seednode.service"]]);
    await expect(ex.restart("hub")).rejects.toMatchObject({ code: "unknown_service" });
  });
});

describe("detached executor", () => {
  it("returns before the real action runs, reports the result, and still refuses unknown names at once", async () => {
    const events: string[] = [];
    const inner = { start: async () => {}, stop: async () => {}, restart: async (s: string) => { events.push(`restart:${s}`); } };
    const results: unknown[] = [];
    const d = detached(inner, (n) => n === "hub", { delayMs: 50, onResult: (r) => results.push(r) });
    await d.restart("hub");
    expect(events).toEqual([]);
    await new Promise((r) => setTimeout(r, 150));
    expect(events).toEqual(["restart:hub"]);
    expect(results).toEqual([{ command: "restart", service: "hub", ok: true }]);
    await expect(d.restart("nope")).rejects.toMatchObject({ code: "unknown_service" });
  });

  it("an inner failure goes to onResult, not to the caller", async () => {
    const inner = { start: async () => {}, stop: async () => {}, restart: async () => { throw new Error("boom"); } };
    const results: Array<{ ok: boolean; error?: string }> = [];
    await detached(inner, () => true, { delayMs: 10, onResult: (r) => results.push(r) }).restart("hub");
    await new Promise((r) => setTimeout(r, 80));
    expect(results).toEqual([{ command: "restart", service: "hub", ok: false, error: "boom" }]);
  });
});
