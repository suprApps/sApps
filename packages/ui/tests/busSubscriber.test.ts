// TASK-UI-003: Hub events into stores, the SSE parser, and reconnecting.
import { afterEach, describe, expect, it, vi } from "vitest";
import { get } from "svelte/store";
import { applyUiEvent, parseSse, startBusSubscriber, type OpenEventStream } from "../src/lib/services/busSubscriber.js";
import { eventsOpener } from "../src/lib/services/hubApi.js";
import { hubStatus, networkMode, queuedCount } from "../src/lib/stores/hub.js";
import { eventStream, lastEventAt } from "../src/lib/stores/sync.js";

afterEach(() => {
  networkMode.set("online");
  hubStatus.set("draft");
  queuedCount.set(0);
  eventStream.set("connecting");
  lastEventAt.set(null);
});

/** A stream that yields the given chunks, then stays open until `end()` (or ends at once). */
function streamOf(chunks: string[], keepOpen = false) {
  let close!: () => void;
  const ended = new Promise<void>((r) => (close = r));
  const stream = new ReadableStream<Uint8Array>({
    async start(c) {
      for (const chunk of chunks) c.enqueue(new TextEncoder().encode(chunk));
      if (keepOpen) await ended;
      c.close();
    },
  });
  return { stream, end: close };
}
const sse = (e: unknown) => `data: ${JSON.stringify(e)}\n\n`;
const until = async (check: () => boolean) => {
  const end = Date.now() + 2_000;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 5));
  }
};

describe("applyUiEvent", () => {
  it("NodeReady island -> island; PeerReconnected -> online (the Hub sends both as network events)", () => {
    expect(applyUiEvent({ type: "network", mode: "island" })).toBe(true);
    expect(get(networkMode)).toBe("island");
    applyUiEvent({ type: "network", mode: "online" });
    expect(get(networkMode)).toBe("online");
    expect(get(lastEventAt)).not.toBeNull();
  });

  it("snapshot, Hub status (HubActivated), queue and stale-module events", () => {
    applyUiEvent({ type: "snapshot", networkMode: "island", status: "active", queued: 3 });
    expect([get(networkMode), get(hubStatus), get(queuedCount)]).toEqual(["island", "active", 3]);
    applyUiEvent({ type: "hubStatus", status: "suspended" });
    expect(get(hubStatus)).toBe("suspended");
    applyUiEvent({ type: "queue", queued: 0 });
    expect(get(queuedCount)).toBe(0);
    const onData = vi.fn();
    applyUiEvent({ type: "data", module: "O2C" }, { onData });
    expect(onData).toHaveBeenCalledWith("O2C");
  });

  it("anything else is ignored and changes nothing", () => {
    for (const bad of [null, "x", { type: "network", mode: "reconnecting" }, { type: "data", module: "BOM" }, { type: "network", mode: "online", fromHub: "did:key:z" }, { type: "payload", payload: {} }]) {
      expect(applyUiEvent(bad)).toBe(false);
    }
    expect([get(networkMode), get(lastEventAt)]).toEqual(["online", null]);
  });
});

describe("parseSse", () => {
  it("whole events only, data lines joined, comments and other fields dropped, CRLF too", () => {
    expect(parseSse(": ping\n\ndata: {\"a\":1}\n\ndata: {\"b\"")).toEqual({ events: ['{"a":1}'], rest: 'data: {"b"' });
    expect(parseSse("event: x\r\nid: 3\r\ndata:{\"c\":2}\r\n\r\n")).toEqual({ events: ['{"c":2}'], rest: "" });
    expect(parseSse("data: a\ndata: b\n\n")).toEqual({ events: ["a\nb"], rest: "" });
  });
});

describe("startBusSubscriber", () => {
  it("applies events split across chunks and reports live", async () => {
    const { stream, end } = streamOf([
      sse({ type: "snapshot", networkMode: "online", status: "active", queued: 1 }).slice(0, 20),
      sse({ type: "snapshot", networkMode: "online", status: "active", queued: 1 }).slice(20) + "not json\n\n" + sse({ type: "network", mode: "island" }),
    ], true);
    const states: string[] = [];
    const stop = startBusSubscriber(async () => stream, { onState: (s) => states.push(s) });
    await until(() => get(networkMode) === "island");
    expect([get(hubStatus), get(queuedCount), get(eventStream)]).toEqual(["active", 1, "live"]);
    expect(states).toEqual(["connecting", "live"]);
    stop();
    end();
  });

  it("reopens after a loss, waiting longer each time up to the cap, and stops cleanly", async () => {
    const waits: number[] = [];
    let opens = 0;
    const open: OpenEventStream = async () => {
      opens++;
      if (opens < 4) throw new Error("Hub not up yet");
      return streamOf([sse({ type: "network", mode: "island" })], true).stream;
    };
    const stop = startBusSubscriber(open, { sleep: (ms) => { waits.push(ms); return new Promise((r) => setTimeout(r, 0)); }, maxBackoffMs: 3_000 });
    await until(() => get(networkMode) === "island");
    expect(waits).toEqual([1_000, 2_000, 3_000]);
    expect(get(eventStream)).toBe("live");
    stop();
  });

  it("an event over 64 KiB drops the stream instead of growing without end", async () => {
    let opens = 0;
    const stop = startBusSubscriber(async () => {
      opens++;
      return streamOf(["data: " + "x".repeat(70_000)], false).stream;
    }, { sleep: () => new Promise((r) => setTimeout(r, 0)) }); // a real yield, so the retries cannot starve the timers
    await until(() => opens >= 2);
    stop();
    expect(get(networkMode)).toBe("online");
  });
});

describe("eventsOpener", () => {
  it("sends the token as a header to /api/events and refuses a non-2xx answer", async () => {
    const body = new ReadableStream<Uint8Array>();
    const doFetch = vi.fn(async () => new Response(body, { status: 200 }));
    const open = eventsOpener("t".repeat(40), doFetch as unknown as typeof fetch);
    await open(new AbortController().signal);
    const [path, init] = doFetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(path).toBe("/api/events");
    expect(init).toMatchObject({ credentials: "omit", headers: { authorization: `Bearer ${"t".repeat(40)}` } });
    doFetch.mockResolvedValueOnce(new Response("nope", { status: 503 }));
    await expect(open(new AbortController().signal)).rejects.toMatchObject({ status: 503 });
  });
});
