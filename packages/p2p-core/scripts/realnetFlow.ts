// The client side of the real-network run, shared by the Node script (realnet.ts) and the browser page (realnetPage.ts).
// It imports only the browser entry and browser-safe packages, so the same code is bundled for Chrome.
//
// Stages, one `report` call each:
//   seednode_connected  dial the Seednode (wss) alone
//   signin_relay        DID sign-in to the Hub through the Seednode circuit (the relayed path)
//   webrtc              dial <seednode>/p2p-circuit/webrtc/<hub> and check the link is direct (no relay limits)
//   candidate_type      which ICE candidate pair carried it, when the runtime can say
//   signin_webrtc       sign in again over the WebRTC link
import { multiaddr } from "@multiformats/multiaddr";
import { publicKeyFromRaw } from "@libp2p/crypto/keys";
import { peerIdFromPublicKey } from "@libp2p/peer-id";
import { didToPublicKey, signIn, type HubNode, type Signer } from "../src/browser.js";

export type Report = (stage: string, data?: Record<string, unknown>) => void;

export type FlowInput = {
  node: HubNode;
  signer: Signer;
  /** The Seednode address as the Hub config has it, ending in /p2p/<seednode id>. */
  seedAddr: string;
  hubDid: string;
  relayOnly: boolean;
  /** Fail the run when the WebRTC upgrade or the sign-in over it fails. Implied by relayOnly. */
  requireWebrtc: boolean;
  seedTimeoutMs: number;
  signInTimeoutMs: number;
  webrtcTimeoutMs: number;
  report: Report;
  /** Best effort: "<local type>/<remote type>" of the selected ICE pair, or null when unknown. */
  candidateType?: () => Promise<string | null>;
};

/** The libp2p peer id a did:key Hub has: derived from the same public key, so a client needs only the DID. */
export const hubPeerId = (hubDid: string): string =>
  peerIdFromPublicKey(publicKeyFromRaw(didToPublicKey(hubDid)) as Parameters<typeof peerIdFromPublicKey>[0]).toString();

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e)).slice(0, 300);

/** Run the stages. Resolves true on a pass. Never throws: a failed stage is reported and ends the run. */
export async function runClientFlow(i: FlowInput): Promise<boolean> {
  const { node, report } = i;
  let hubId: string;
  try {
    hubId = hubPeerId(i.hubDid);
    if (!/\/p2p\/[^/]+$/.test(i.seedAddr)) throw new Error("the Seednode address must end in /p2p/<seednode id>");
  } catch (error) {
    report("config", { ok: false, error: message(error) });
    return false;
  }

  const stage = async <T>(name: string, ms: number, fn: (signal: AbortSignal) => Promise<T>, extra?: (r: T) => Record<string, unknown>): Promise<T | null> => {
    const started = Date.now();
    try {
      const r = await fn(AbortSignal.timeout(ms));
      report(name, { ok: true, ms: Date.now() - started, ...(extra ? extra(r) : {}) });
      return r;
    } catch (error) {
      report(name, { ok: false, ms: Date.now() - started, error: message(error) });
      return null;
    }
  };

  const seed = await stage("seednode_connected", i.seedTimeoutMs, (signal) => node.dial(multiaddr(i.seedAddr), { signal }),
    (c) => ({ remoteAddr: c.remoteAddr.toString() }));
  if (!seed) return false;

  const relayAddr = `${i.seedAddr}/p2p-circuit/p2p/${hubId}`;
  const viaRelay = await stage("signin_relay", i.signInTimeoutMs, (signal) => signIn(node, { did: i.hubDid, addrs: [relayAddr] }, i.signer, { signal }),
    () => ({
      circuit: node.getConnections().some((c) => c.remotePeer.toString() === hubId && c.remoteAddr.toString().includes("/p2p-circuit") && c.limits !== undefined),
    }));
  if (!viaRelay) return false;

  const webrtcAddr = `${i.seedAddr}/p2p-circuit/webrtc/p2p/${hubId}`;
  const direct = await stage("webrtc", i.webrtcTimeoutMs, async (signal) => {
    const conn = await node.dial(multiaddr(webrtcAddr), { signal });
    if (conn.limits !== undefined || !conn.remoteAddr.toString().includes("/webrtc")) throw new Error("the link is still the limited relay circuit");
    return conn;
  }, (c) => ({ upgraded: true, remoteAddr: c.remoteAddr.toString(), relayOnly: i.relayOnly }));

  if (!direct) {
    report("candidate_type", { type: null });
    return !i.requireWebrtc;
  }
  let type: string | null = null;
  try {
    type = (await i.candidateType?.()) ?? null;
  } catch {
    type = null;
  }
  report("candidate_type", { type, note: type ? undefined : "this runtime does not expose the selected ICE pair" });

  const viaWebrtc = await stage("signin_webrtc", i.signInTimeoutMs, (signal) => signIn(node, { did: i.hubDid, addrs: [webrtcAddr] }, i.signer, { signal }));
  return viaWebrtc !== null || !i.requireWebrtc;
}
