/**
 * Ping one peer on a timer so a proxy (Cloudflare Tunnel) does not close an idle connection, and so a dead link is noticed.
 *
 *  - Never two pings at once: a tick while one is in flight is skipped. libp2p ping allows 1 outbound stream per connection.
 *  - Each ping is aborted after `timeoutMs`. @libp2p/ping 3 has no timeout of its own on the dialling side: without a
 *    signal a lost pong keeps its stream open forever, and every later ping fails with
 *    "Too many outbound protocol streams for protocol /ipfs/ping/1.0.0 - 2/1".
 *  - After `closeAfterFailures` failures in a row the connection is closed, so the connection manager dials it again
 *    (a relay connection is tagged keep-alive) instead of keeping a dead link.
 */
import type { Connection } from "@libp2p/interface";

export type PingService = { ping(peer: Connection["remotePeer"], options?: { signal?: AbortSignal }): Promise<number> };

export type KeepaliveOptions = {
  intervalMs: number;
  /** Default: half the interval, at most 10 s. */
  timeoutMs?: number;
  /** Default 3. 0 never closes. */
  closeAfterFailures?: number;
  onError?: (error: unknown, failuresInARow: number) => void;
};

/** Start pinging whatever `target()` returns (undefined: nothing to ping this tick). Returns stop(). */
export function startKeepalive(ping: PingService, target: () => Connection | undefined, opts: KeepaliveOptions): () => void {
  const timeoutMs = opts.timeoutMs ?? Math.min(10_000, Math.max(1_000, Math.floor(opts.intervalMs / 2)));
  const closeAfter = opts.closeAfterFailures ?? 3;
  let inFlight = false;
  let failures = 0;
  const tick = async () => {
    const conn = target();
    if (inFlight || !conn) return;
    inFlight = true;
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(new Error(`keepalive: no pong within ${timeoutMs} ms`)), timeoutMs);
    try {
      await ping.ping(conn.remotePeer, { signal: abort.signal });
      failures = 0;
    } catch (error) {
      failures++;
      opts.onError?.(error, failures);
      if (closeAfter > 0 && failures >= closeAfter) {
        failures = 0;
        await conn.close({ signal: AbortSignal.timeout(2_000) }).catch(() => conn.abort(new Error("keepalive: peer stopped answering pings")));
      }
    } finally {
      clearTimeout(timer);
      inFlight = false;
    }
  };
  const timer = setInterval(() => void tick(), opts.intervalMs);
  timer.unref?.();
  return () => clearInterval(timer);
}
