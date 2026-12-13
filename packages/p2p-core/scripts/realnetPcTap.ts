// Imported first by realnetPage.ts so it runs before libp2p captures RTCPeerConnection.
// Best effort: remember every RTCPeerConnection so the selected ICE pair can be read after the upgrade.
export const peers: RTCPeerConnection[] = [];
const NativePC = globalThis.RTCPeerConnection;
globalThis.RTCPeerConnection = class extends NativePC {
  constructor(config?: RTCConfiguration) {
    super(config);
    peers.push(this);
  }
} as typeof RTCPeerConnection;
