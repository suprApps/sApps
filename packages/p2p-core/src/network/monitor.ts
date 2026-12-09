/**
 * A health monitor: polls many nodes for their signed status report and tracks up / down.
 *
 * It has no network of its own. The fetcher is injected (`statusFetcher` wraps `fetchStatus`), so
 * the only thing it can ever send a node is the status request. A node is `unknown` until its first
 * poll, `up` after a good report, and `down` after `missThreshold` polls in a row that gave no good
 * report. One good report makes it `up` again. Memory is one fixed record per target: the last
 * report, a miss count and the last error code. Nothing grows with the number of polls.
 *
 * shortcut: each round polls every target at once. Past a few hundred targets, poll in batches.
 */
import type { HubNode } from "./node.js";
import { fetchStatus, StatusError, type StatusReport, type StatusTarget } from "./status.js";

export const MONITOR_MAX_TARGETS = 1_000;

export type NodeState = "unknown" | "up" | "down";

export type NodeHealth = {
  readonly target: StatusTarget;
  state: NodeState;
  /** Polls in a row without a good report. */
  misses: number;
  /** The last good report, or null. */
  report: StatusReport | null;
  /** Monitor clock (ms) of the last good report, or null. */
  lastOkAt: number | null;
  /** Error code of the last failed poll, or null after a good one. */
  lastError: string | null;
};

export type StatusFetcher = (target: StatusTarget, signal: AbortSignal) => Promise<StatusReport>;

export type MonitorOptions = {
  targets: StatusTarget[];
  fetch: StatusFetcher;
  /** Milliseconds. Injected so tests need no real time. */
  now?: () => number;
  intervalMs?: number;
  /** Polls in a row without a good report before a node is `down`. Default 3. */
  missThreshold?: number;
  /** Per-poll time limit. Default 5000 ms. */
  pollTimeoutMs?: number;
  /** Notified when a node's state changes. */
  onChange?: (target: StatusTarget, from: NodeState, to: NodeState) => void;
};

export type Monitor = {
  /** Poll every target once and update their state. Never throws. */
  pollOnce(): Promise<void>;
  /** Poll now and then every `intervalMs`, one round at a time. */
  start(): void;
  stop(): void;
  health(): NodeHealth[];
  stateOf(did: string): NodeState | undefined;
};

/** A fetcher that asks over a real node. */
export const statusFetcher = (node: HubNode, opts: { now?: () => Date } = {}): StatusFetcher =>
  (target, signal) => fetchStatus(node, target, { signal, ...(opts.now ? { now: opts.now } : {}) });

export function createMonitor(opts: MonitorOptions): Monitor {
  if (opts.targets.length > MONITOR_MAX_TARGETS) throw new RangeError(`at most ${MONITOR_MAX_TARGETS} targets`);
  const threshold = opts.missThreshold ?? 3;
  if (!Number.isInteger(threshold) || threshold < 1) throw new RangeError("missThreshold must be a whole number of at least 1");
  const now = opts.now ?? Date.now;
  const intervalMs = opts.intervalMs ?? 10_000;
  const entries = new Map<string, NodeHealth>();
  for (const target of opts.targets) {
    if (entries.has(target.did)) throw new RangeError(`duplicate target ${target.did}`);
    entries.set(target.did, { target, state: "unknown", misses: 0, report: null, lastOkAt: null, lastError: null });
  }

  const set = (h: NodeHealth, to: NodeState) => {
    if (h.state === to) return;
    const from = h.state;
    h.state = to;
    try {
      opts.onChange?.(h.target, from, to);
    } catch {
      // a listener's failure must not stop polling
    }
  };

  const pollTarget = async (h: NodeHealth) => {
    try {
      const report = await opts.fetch(h.target, AbortSignal.timeout(opts.pollTimeoutMs ?? 5_000));
      h.report = report;
      h.lastOkAt = now();
      h.lastError = null;
      h.misses = 0;
      set(h, "up");
    } catch (error) {
      h.lastError = error instanceof StatusError ? error.code : "unreachable";
      h.misses = Math.min(h.misses + 1, threshold);
      if (h.misses >= threshold) set(h, "down");
    }
  };

  let timer: ReturnType<typeof setTimeout> | null = null;
  let running = false;
  const pollOnce = async () => {
    await Promise.all([...entries.values()].map(pollTarget));
  };
  const loop = async () => {
    await pollOnce();
    if (running) timer = setTimeout(() => void loop(), intervalMs);
  };

  return {
    pollOnce,
    start() {
      if (running) return;
      running = true;
      void loop();
    },
    stop() {
      running = false;
      if (timer) clearTimeout(timer);
      timer = null;
    },
    health: () => [...entries.values()].map((h) => ({ ...h })),
    stateOf: (did) => entries.get(did)?.state,
  };
}
