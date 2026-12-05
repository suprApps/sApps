// Bus subscriber (TASK-UI-003): the Hub's live events (hub-node uiEvents.ts, GET /api/events) into stores.
//
// The Hub forwards a fixed set of bus events as server-sent events; each is checked with a strict
// schema here, and anything else is ignored. What each event does:
//   snapshot  -> networkMode, hubStatus, queuedCount         (first event on every connect)
//   network   -> networkMode       (NodeReady, PeerReconnected, PeerDisconnected on the Hub)
//   hubStatus -> hubStatus         (e.g. HubActivated: draft -> active)
//   queue     -> queuedCount       (the outbound B2B queue)
//   data      -> onData(module)    (B2BMessageReceived: that module's views are stale)
// The stream is reopened after a loss, waiting 1 s, 2 s, 4 s ... up to 30 s between tries.
import { z } from "zod";
import { HubStatusSchema } from "@sapps/shared-schemas";
import { hubStatus, networkMode, queuedCount } from "../stores/hub.js";
import { eventStream, lastEventAt } from "../stores/sync.js";

const mode = z.enum(["online", "island"]);
export const UiEventSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("snapshot"), networkMode: mode, status: HubStatusSchema.nullable(), queued: z.number().int().nonnegative() }),
  z.strictObject({ type: z.literal("network"), mode }),
  z.strictObject({ type: z.literal("hubStatus"), status: HubStatusSchema }),
  z.strictObject({ type: z.literal("queue"), queued: z.number().int().nonnegative() }),
  z.strictObject({ type: z.literal("data"), module: z.enum(["P2P", "O2C", "SupplyChain"]) }),
]);
export type UiEvent = z.infer<typeof UiEventSchema>;
export type StaleModule = Extract<UiEvent, { type: "data" }>["module"];

const MAX_BUFFER = 64 * 1024;

/** Pure: complete events in `buffer` (blank-line separated), and what is left over. Only `data:` lines count. */
export function parseSse(buffer: string): { events: string[]; rest: string } {
  const normalised = buffer.replace(/\r\n/g, "\n");
  const blocks = normalised.split("\n\n");
  const rest = blocks.pop() ?? "";
  const events = blocks
    .map((b) => b.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).replace(/^ /, "")).join("\n"))
    .filter((d) => d.length > 0);
  return { events, rest };
}

/** Write one checked event to the stores. Returns false for an event that is not valid (ignored). */
export function applyUiEvent(raw: unknown, hooks: { onData?: (module: StaleModule) => void } = {}): boolean {
  const parsed = UiEventSchema.safeParse(raw);
  if (!parsed.success) return false;
  const e = parsed.data;
  lastEventAt.set(Date.now());
  switch (e.type) {
    case "snapshot":
      networkMode.set(e.networkMode);
      if (e.status) hubStatus.set(e.status);
      queuedCount.set(e.queued);
      break;
    case "network":
      networkMode.set(e.mode);
      break;
    case "hubStatus":
      hubStatus.set(e.status);
      break;
    case "queue":
      queuedCount.set(e.queued);
      break;
    case "data":
      hooks.onData?.(e.module);
      break;
  }
  return true;
}

export type OpenEventStream = (signal: AbortSignal) => Promise<ReadableStream<Uint8Array>>;

export type SubscriberOptions = {
  onData?: (module: StaleModule) => void;
  onState?: (state: "connecting" | "live" | "down") => void;
  /** For tests. */
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  maxBackoffMs?: number;
};

const defaultSleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((ok) => {
    const t = setTimeout(ok, ms);
    signal.addEventListener("abort", () => { clearTimeout(t); ok(); }, { once: true });
  });

/** Keep a stream open and apply its events until `stop()` is called. */
export function startBusSubscriber(open: OpenEventStream, opts: SubscriberOptions = {}): () => void {
  const controller = new AbortController();
  const sleep = opts.sleep ?? defaultSleep;
  const maxBackoff = opts.maxBackoffMs ?? 30_000;
  const setState = (s: "connecting" | "live" | "down") => {
    eventStream.set(s);
    opts.onState?.(s);
  };

  void (async () => {
    let backoff = 1_000;
    while (!controller.signal.aborted) {
      setState("connecting");
      try {
        const reader = (await open(controller.signal)).getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        let live = false;
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          if (buffer.length > MAX_BUFFER) throw new Error("event too large");
          const { events, rest } = parseSse(buffer);
          buffer = rest;
          for (const text of events) {
            let raw: unknown;
            try {
              raw = JSON.parse(text);
            } catch {
              continue;
            }
            if (applyUiEvent(raw, opts.onData ? { onData: opts.onData } : {}) && !live) {
              live = true;
              backoff = 1_000; // a working stream resets the wait
              setState("live");
            }
          }
        }
      } catch {
        /* lost: retry below */
      }
      if (controller.signal.aborted) break;
      setState("down");
      await sleep(backoff, controller.signal);
      backoff = Math.min(backoff * 2, maxBackoff);
    }
  })();

  return () => controller.abort();
}
