// Identity layer public API
export {
  generateKeyPair,
  publicKeyToDID,
  didToPublicKey,
  isDidKey,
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
} from './did.js';

export * from './hns.js';
export * from './authProof.js';

export {
  createKey,
  loadKey,
  keystoreExists,
  type KeystoreHandle,
} from './keystore.js';
