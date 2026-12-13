/**
 * Length-prefixed text frames on a libp2p stream. Pure: no Node-only imports, so the browser entry can use it.
 */
import type { Stream } from "@libp2p/interface";

const HEADER = 4;

export function encodeFrame(text: string): Uint8Array {
  const body = new TextEncoder().encode(text);
  const out = new Uint8Array(HEADER + body.length);
  new DataView(out.buffer).setUint32(0, body.length, false);
  out.set(body, HEADER);
  return out;
}

/**
 * Read one frame. Throws when the declared length is over `maxBytes` (before reading the body),
 * when the stream ends early, or when `signal` aborts.
 */
export async function readFrame(stream: Stream, maxBytes: number, signal: AbortSignal): Promise<string> {
  const it = stream[Symbol.asyncIterator]();
  // Chunks are kept as they come and joined once, so a slow drip costs O(n), not O(n^2).
  const chunks: Uint8Array[] = [];
  let total = 0;
  let need: number | null = null;

  const join = (): Uint8Array => {
    const out = new Uint8Array(total);
    let at = 0;
    for (const c of chunks) {
      out.set(c, at);
      at += c.length;
    }
    return out;
  };

  const onAbort = () => stream.abort(new Error("timed out"));
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    for (;;) {
      if (need === null && total >= HEADER) {
        // Only the first chunks are joined, and only once: the header is 4 bytes.
        const head = join();
        chunks.length = 0;
        chunks.push(head);
        need = new DataView(head.buffer, head.byteOffset, head.byteLength).getUint32(0, false);
        if (need > maxBytes) throw new Error(`frame of ${need} bytes is over the ${maxBytes} byte limit`);
      }
      if (need !== null && total >= HEADER + need) {
        return new TextDecoder("utf-8", { fatal: true }).decode(join().subarray(HEADER, HEADER + need));
      }
      const next = await it.next();
      if (next.done) throw new Error("stream ended before the frame was complete");
      const chunk = next.value.subarray();
      chunks.push(chunk);
      total += chunk.length;
    }
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}
export async function writeFrame(stream: Stream, text: string): Promise<void> {
  if (!stream.send(encodeFrame(text))) await stream.onDrain();
}
