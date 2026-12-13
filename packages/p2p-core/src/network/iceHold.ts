/**
 * Node only. Hold back a peer connection's ICE candidates until gathering has produced the useful ones.
 *
 * Why: libdatachannel reports host candidates at once and server-reflexive / relay candidates (STUN, TURN) tens to hundreds of ms
 * later. @libp2p/webrtc sends each one to the browser as it appears. A browser forced to TURN (iceTransportPolicy "relay") can
 * reach none of the host addresses, so Chrome and Safari mark every pair failed and the connection becomes "failed" before the
 * Hub's srflx / relay candidates arrive. Sending them together fixes that.
 *
 * Release rule, whichever comes first: gathering is "complete", a relay candidate was seen (plus a short grace for srflx), or maxHoldMs.
 * shortcut: one global patch of node-datachannel's RTCPeerConnection, needed because @libp2p/webrtc 7 builds the peer connection
 * itself. Upgrade when it takes a peer-connection factory option.
 */
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

export type HoldOptions = { maxHoldMs: number; relayGraceMs: number };
export const DEFAULT_HOLD: HoldOptions = { maxHoldMs: 2_000, relayGraceMs: 150 };

type Deliver<E> = (e: E) => void;

const RANK: Record<string, number> = { relay: 0, srflx: 1, prflx: 2, host: 3 };
const rank = (candidate: string | undefined): number => RANK[/ typ (\w+)/.exec(candidate ?? "")?.[1] ?? ""] ?? 4;

/**
 * Buffers events until released, then passes them on relay first, then srflx, then host (stable within a type), and everything
 * after straight through. Relay first because a relay-only browser fails within milliseconds on host pairs it cannot reach
 * (the TURN server refuses a permission for them) and gives up before later candidates arrive.
 */
export class CandidateHold<E> {
  private buffer: { e: E; rank: number }[] = [];
  private released = false;
  private timers: ReturnType<typeof setTimeout>[] = [];

  constructor(private readonly deliver: () => Deliver<E> | null, private readonly opts: HoldOptions = DEFAULT_HOLD) {
    this.timers.push(setTimeout(() => this.release(), opts.maxHoldMs));
    for (const t of this.timers) t.unref?.();
  }

  push(e: E, candidate: string | undefined): void {
    if (this.released) {
      this.deliver()?.(e);
      return;
    }
    this.buffer.push({ e, rank: rank(candidate) });
    if (candidate !== undefined && / typ relay\b/.test(candidate)) {
      const t = setTimeout(() => this.release(), this.opts.relayGraceMs);
      t.unref?.();
      this.timers.push(t);
    }
  }

  /** Send what is held and stop holding. Safe to call more than once. */
  release(): void {
    if (this.released) return;
    this.released = true;
    for (const t of this.timers) clearTimeout(t);
    this.timers = [];
    const out = this.buffer;
    this.buffer = [];
    for (const { e } of out.sort((a, b) => a.rank - b.rank)) this.deliver()?.(e);
  }
}

/** The ESM build of node-datachannel's polyfill that @libp2p/webrtc imports. require() would give the CJS build, a different class. */
export async function loadNodeDatachannelPolyfill(): Promise<{ RTCPeerConnection: { prototype: Record<string, (...a: unknown[]) => unknown> } }> {
  const webrtcEntry = createRequire(import.meta.url).resolve("@libp2p/webrtc");
  const cjs = createRequire(webrtcEntry).resolve("node-datachannel/polyfill");
  const esm = cjs.replace(/dist[\\/]cjs[\\/]polyfill[\\/]index\.cjs$/, "dist/esm/polyfill/index.mjs");
  return (await import(pathToFileURL(esm).href)) as Awaited<ReturnType<typeof loadNodeDatachannelPolyfill>>;
}

type PcLike = {
  onicecandidate: ((e: { candidate?: { candidate?: string } | null }) => void) | null;
  iceGatheringState?: string;
  connectionState?: string;
  addEventListener(type: string, fn: () => void): void;
};

let installed = false;

/** Patch node-datachannel once per process. Every peer connection then holds its candidates as described above. */
export async function installIceCandidateHold(opts: HoldOptions = DEFAULT_HOLD): Promise<void> {
  if (installed) return;
  installed = true;
  const proto = (await loadNodeDatachannelPolyfill()).RTCPeerConnection.prototype;
  const seen = new WeakSet<object>();
  const original = proto.setLocalDescription!;
  proto.setLocalDescription = function (this: PcLike, ...args: unknown[]) {
    if (!seen.has(this)) {
      seen.add(this);
      let handler = this.onicecandidate;
      type Ev = Parameters<NonNullable<PcLike["onicecandidate"]>>[0];
      const hold = new CandidateHold<Ev>(() => handler, opts);
      Object.defineProperty(this, "onicecandidate", {
        configurable: true,
        get: () => (e: Ev) => hold.push(e, e.candidate?.candidate),
        set: (fn: PcLike["onicecandidate"]) => {
          handler = fn;
        },
      });
      this.addEventListener("icegatheringstatechange", () => {
        if (this.iceGatheringState === "complete") hold.release();
      });
      this.addEventListener("connectionstatechange", () => {
        if (this.connectionState === "connected" || this.connectionState === "failed" || this.connectionState === "closed") hold.release();
      });
    }
    return original.apply(this, args);
  };
}
