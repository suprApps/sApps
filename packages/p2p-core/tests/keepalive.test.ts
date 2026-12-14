import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Connection } from "@libp2p/interface";
import { startKeepalive, type PingService } from "../src/network/keepalive.js";

const fakeConn = () => {
  const c = { remotePeer: "peer", close: vi.fn(async () => {}), abort: vi.fn() };
  return c as unknown as Connection & { close: ReturnType<typeof vi.fn> };
};

describe("startKeepalive", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("never has two pings in flight and aborts a ping that gets no answer", async () => {
    let inFlight = 0;
    let most = 0;
    const signals: AbortSignal[] = [];
    // A pong that never comes: the ping only ends when its signal aborts.
    const ping: PingService = {
      ping: (_p, o) => new Promise((_ok, no) => {
        inFlight++;
        most = Math.max(most, inFlight);
        signals.push(o!.signal!);
        o!.signal!.addEventListener("abort", () => { inFlight--; no(new Error("timed out")); });
      }),
    };
    const errors: number[] = [];
    const conn = fakeConn();
    const stop = startKeepalive(ping, () => conn, { intervalMs: 1_000, timeoutMs: 2_500, closeAfterFailures: 0, onError: (_e, n) => errors.push(n) });
    await vi.advanceTimersByTimeAsync(10_000);
    stop();
    expect(most).toBe(1);
    expect(signals.length).toBeGreaterThanOrEqual(3);
    expect(errors.slice(0, 3)).toEqual([1, 2, 3]);
    expect(conn.close).not.toHaveBeenCalled();
  });

  it("closes the connection after N failures in a row, and a success resets the count", async () => {
    const answers = [false, false, true, false, false, false];
    const ping: PingService = { ping: async () => { if (!answers.shift()) throw new Error("no pong"); return 1; } };
    const conn = fakeConn();
    const stop = startKeepalive(ping, () => conn, { intervalMs: 1_000, closeAfterFailures: 3 });
    await vi.advanceTimersByTimeAsync(5_500);
    expect(conn.close).not.toHaveBeenCalled(); // fail, fail, ok, fail, fail
    await vi.advanceTimersByTimeAsync(1_000);
    expect(conn.close).toHaveBeenCalledTimes(1);
    stop();
  });

  it("skips a tick when there is nothing to ping", async () => {
    const ping: PingService = { ping: vi.fn(async () => 1) };
    const stop = startKeepalive(ping, () => undefined, { intervalMs: 1_000 });
    await vi.advanceTimersByTimeAsync(3_500);
    stop();
    expect(ping.ping).not.toHaveBeenCalled();
  });
});
