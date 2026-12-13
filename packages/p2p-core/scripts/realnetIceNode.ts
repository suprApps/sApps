// Node side of --debug-ice: hooks the RTCPeerConnection class that @libp2p/webrtc uses (node-datachannel's polyfill),
// so every peer connection the Hub or the Node client makes is logged by realnetIce.ts. Call once, before the first dial.
import { loadNodeDatachannelPolyfill } from "../src/network/iceHold.js";
import type { Report } from "./realnetFlow.js";
import { watchPeerConnection } from "./realnetIce.js";

export async function installNodeIceDebug(report: Report, side: string): Promise<void> {
  const proto = (await loadNodeDatachannelPolyfill()).RTCPeerConnection.prototype;
  const seen = new WeakSet<object>();
  for (const name of ["setLocalDescription", "setRemoteDescription"] as const) {
    const original = proto[name]!;
    proto[name] = function (this: object, ...args: unknown[]) {
      if (!seen.has(this)) {
        seen.add(this);
        watchPeerConnection(this as never, report, side);
      }
      return original.apply(this, args);
    };
  }
}
