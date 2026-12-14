// Imported first by realnetPage.ts so it runs before libp2p captures RTCPeerConnection.
// Best effort: remember every RTCPeerConnection so the selected ICE pair can be read after the upgrade.
export const peers: RTCPeerConnection[] = [];
/** Set by the page when ?debug=1: called with every new peer connection. */
export const hooks: { onPeer?: (pc: RTCPeerConnection) => void } = {};
const NativePC = globalThis.RTCPeerConnection;
globalThis.RTCPeerConnection = class extends NativePC {
  constructor(config?: RTCConfiguration) {
    super(config);
    peers.push(this);
    hooks.onPeer?.(this);
  }
} as typeof RTCPeerConnection;
