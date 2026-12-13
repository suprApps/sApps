// @sapps/p2p-core/browser: the parts of the P2P layer that run in a browser (TASK-P2P-040).
//
// Pure code only: DID keys and signatures, the event bus, B2B message validation, the in-memory
// replay guard and config parsing. Nothing here imports better-sqlite3, Node built-ins
// (fs, path, crypto, util) or the TCP transport; tests/browserBundle.test.ts bundles this file for
// the browser and fails if any of them gets in.
//
// Also here: a dial-only libp2p node (WebSocket, circuit relay, WebRTC) and DID sign-in to a Hub.
// Not here yet: the outbound queue and Helia. They need a browser storage
// backend (OPFS / IndexedDB) in place of SQLite and files.

export {
  generateKeyPair,
  publicKeyToDID,
  didToPublicKey,
  buildDIDDocument,
  signPayload,
  verifyEnvelope,
  signPayloadWith,
  signDetached,
  signDetachedWith,
  verifyDetached,
  keyPairSigner,
  type Signer,
  DIDDocumentSchema,
  SignedEnvelopeSchema,
  VerificationMethodSchema,
  type DIDDocument,
  type SignedEnvelope,
  type KeyPair,
} from "./identity/did.js";

export * from "./identity/hns.js";

export { EventBus, createEventBus, type BusEvents, type BusEventName } from "./messaging/bus.js";

export {
  validateB2BMessage,
  isInvalidB2BMessage,
  isReplayedB2BMessage,
  NonceRegistry,
  InvalidB2BMessage,
  ReplayedB2BMessage,
  SAPPS_VOCAB_CONTEXT,
  type ValidateOptions,
} from "./messaging/schema.js";

export {
  MemoryReplayGuard,
  DEFAULT_REPLAY_WINDOW_MS,
  DEFAULT_REPLAY_MARGIN_MS,
  type ReplayGuard,
  type ReplayGuardOptions,
} from "./messaging/replayGuard.js";

export * from "./config.js";

// TASK-P2P-150: a browser client reaches a Hub through the Seednode and signs in with its DID.
export { createBrowserNode, type BrowserNodeOptions } from "./network/browserNode.js";
export { signIn, AuthError, SAPPS_AUTH_PROTOCOL, AuthAcceptedSchema, type AuthAccepted, type AuthErrorCode, type HubTarget } from "./network/clientAuth.js";
export type { HubNode } from "./network/node.js";