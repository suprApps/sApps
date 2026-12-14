// Opt-in ICE debugging for the real-network kit (realnet.ts --debug-ice, or the page's "debug ICE" box).
// Logs candidate type, protocol and address KIND only (last octet masked). Never usernames, credentials or full addresses.
// Browser-safe: no node imports. The Node hook is in realnetIceNode.ts.
import type { Report } from "./realnetFlow.js";

export type CandidateInfo = { type: string; protocol: string; addrKind: string; addr: string };

const mask = (a: string): string => (a.includes(":") ? `${a.split(":").slice(0, 2).join(":")}::x` : a.replace(/\.\d+$/, ".x"));

export function addrKind(a: string): string {
  if (a.endsWith(".local")) return "mdns";
  if (/^127\./.test(a) || a === "::1") return "loopback";
  if (/^(10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.)/.test(a) || /^(f[cd]|fe80)/i.test(a)) return "private";
  if (/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(a)) return "cgnat";
  return "public";
}

/** Read "candidate:<f> <comp> <proto> <prio> <addr> <port> typ <type> ..." (with or without the "a=" prefix). Null when it is not a candidate. */
export function describeCandidate(line: string | null | undefined): CandidateInfo | null {
  const p = (line ?? "").replace(/^a=/, "").trim().split(/\s+/);
  const typ = p.indexOf("typ");
  if (p.length < 8 || typ < 0 || !p[0]!.startsWith("candidate:")) return null;
  const addr = p[4]!;
  return { type: p[typ + 1] ?? "?", protocol: p[2]!.toLowerCase(), addrKind: addrKind(addr), addr: mask(addr) };
}

/** Candidates inside an SDP, one entry each. */
export function candidatesInSdp(sdp: string | null | undefined): CandidateInfo[] {
  return (sdp ?? "").split(/\r?\n/).map(describeCandidate).filter((c): c is CandidateInfo => c !== null);
}

/** Counts by "type/protocol/kind" for a short log line. */
export function summarize(list: readonly CandidateInfo[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const c of list) out[`${c.type}/${c.protocol}/${c.addrKind}`] = (out[`${c.type}/${c.protocol}/${c.addrKind}`] ?? 0) + 1;
  return out;
}

type PcLike = {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  addEventListener(type: string, fn: any): void;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  addIceCandidate?: (c: any) => Promise<void>;
  iceConnectionState?: string;
  iceGatheringState?: string;
  connectionState?: string;
};

/**
 * Attach logging to one peer connection: every local candidate, every remote candidate added, and ICE / gathering / connection state changes.
 * `side` names who logs ("hub", "page", "node-client").
 */
export function watchPeerConnection(pc: PcLike, report: Report, side: string, t0 = Date.now()): void {
  const at = () => Date.now() - t0;
  const on = (type: string, fn: (e: never) => void) => {
    try {
      pc.addEventListener(type, fn);
    } catch {
      /* not every runtime has every event */
    }
  };
  on("icecandidate", ((e: { candidate?: { candidate?: string } | null }) => {
    const c = describeCandidate(e.candidate?.candidate);
    report("ice_local", c ? { side, at: at(), ...c } : { side, at: at(), end: true });
  }) as never);
  on("icecandidateerror", ((e: { errorCode?: number; errorText?: string; url?: string }) => {
    report("ice_error", { side, at: at(), code: e.errorCode, text: e.errorText, url: (e.url ?? "").replace(/\?.*$/, "") });
  }) as never);
  on("iceconnectionstatechange", (() => report("ice_state", { side, at: at(), ice: pc.iceConnectionState })) as never);
  on("icegatheringstatechange", (() => report("ice_gathering", { side, at: at(), state: pc.iceGatheringState })) as never);
  on("connectionstatechange", (() => report("pc_state", { side, at: at(), state: pc.connectionState })) as never);
  const add = pc.addIceCandidate?.bind(pc);
  if (add) {
    pc.addIceCandidate = async (c: unknown) => {
      const info = describeCandidate((c as { candidate?: string } | null)?.candidate);
      report("ice_remote", info ? { side, at: at(), ...info } : { side, at: at(), end: true });
      return add(c);
    };
  }
}
