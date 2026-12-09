/**
 * A per-peer token bucket. One module for every protocol handler (B2B, block, seat-ack).
 *
 * Each key (a peer id the Noise handshake proved) gets `burst` tokens that refill at `perSec`.
 * One request costs one token. The map holds at most `maxKeys` keys: when it is full, the key that
 * was used longest ago is dropped, so memory stays bounded however many peers show up. Each call is O(1).
 * The clock is injected (a function that returns milliseconds), so tests need no real time.
 *
 * shortcut: a dropped key starts again with a full bucket. A flood from more than `maxKeys` distinct
 * peers can therefore win back some burst; the connection caps in limits.ts bound how many peers
 * can be connected at once. Upgrade to a sketch counter if that is ever not enough.
 */
export type RateLimiter = {
  /** Take one token for `key`. False means over the limit: the caller answers with its fixed refusal. */
  allow(key: string): boolean;
  /** Keys held right now. Never above `maxKeys`. */
  readonly size: number;
};

export type RateLimiterOptions = {
  burst: number;
  perSec: number;
  maxKeys: number;
  now?: () => number;
};

export function createRateLimiter(opts: RateLimiterOptions): RateLimiter {
  const { burst, perSec, maxKeys } = opts;
  const now = opts.now ?? Date.now;
  // A Map keeps insertion order. Re-inserting a key on each use puts it last, so the first key is the stalest.
  const buckets = new Map<string, { tokens: number; at: number }>();

  return {
    allow(key) {
      const t = now();
      let b = buckets.get(key);
      if (b) {
        buckets.delete(key);
        b.tokens = Math.min(burst, b.tokens + (Math.max(0, t - b.at) * perSec) / 1000);
        b.at = t;
      } else {
        if (buckets.size >= maxKeys) buckets.delete(buckets.keys().next().value as string);
        b = { tokens: burst, at: t };
      }
      buckets.set(key, b);
      if (b.tokens < 1) return false;
      b.tokens -= 1;
      return true;
    },
    get size() {
      return buckets.size;
    },
  };
}
