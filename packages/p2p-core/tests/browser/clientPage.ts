// Test-only page script: bundled for the browser and run in real Chromium by tests/browserClient.test.ts.
// It imports only the browser entry, so it cannot use anything the browser entry does not offer.
import { multiaddr } from "@multiformats/multiaddr";
import { createBrowserNode, generateKeyPair, keyPairSigner, publicKeyToDID, signIn, type HubNode, type Signer } from "../../src/browser.js";

type Run = { seedAddr: string; hubId: string; hubDid: string; webrtcTimeoutMs: number };

let node: HubNode | null = null;
let signer: Signer | null = null;
let stage = "idle";

async function work(r: Run, n: HubNode, s: Signer) {
  stage = "relay sign-in";
  const relayAddr = `${r.seedAddr}/p2p-circuit/p2p/${r.hubId}`;
  const accepted = await signIn(n, { did: r.hubDid, addrs: [relayAddr] }, s, { signal: AbortSignal.timeout(15_000) });
  const relayed = n.getConnections().map((c) => ({ remote: c.remotePeer.toString(), addr: c.remoteAddr.toString(), limited: c.limits !== undefined }));

  stage = "webrtc upgrade";
  let webrtc = false;
  let webrtcError = "";
  try {
    const conn = await n.dial(multiaddr(`${r.seedAddr}/p2p-circuit/webrtc/p2p/${r.hubId}`), { signal: AbortSignal.timeout(r.webrtcTimeoutMs) });
    webrtc = conn.limits === undefined && conn.remoteAddr.toString().includes("/webrtc");
  } catch (error) {
    webrtcError = error instanceof Error ? error.message : String(error);
  }
  return { token: accepted.token, relayed, webrtc, webrtcError };
}

const api = {
  /** Make the client key and start the node. Returns the DID the Hub must allow. */
  async init(allowInsecureLocal = true): Promise<string> {
    signer = keyPairSigner(generateKeyPair());
    node = await createBrowserNode({ identity: signer, ...(allowInsecureLocal ? { allowInsecureLocal } : {}) });
    return publicKeyToDID(signer.publicKey);
  },
  /** One round trip over the relay, then a try at the WebRTC upgrade. A hard timeout names the stage that hung. */
  async run(r: Run) {
    if (!node || !signer) throw new Error("init first");
    const hang = new Promise<never>((_, no) => setTimeout(() => no(new Error(`page timeout at stage: ${stage}`)), 30_000));
    return await Promise.race([work(r, node, signer), hang]);
  },
  async stop() {
    await node?.stop();
  },
};

(globalThis as unknown as { sapps: typeof api }).sapps = api;
