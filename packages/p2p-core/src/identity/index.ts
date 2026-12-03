// Identity layer public API
export {
  generateKeyPair,
  publicKeyToDID,
  didToPublicKey,
  buildDIDDocument,
  signPayload,
  verifyEnvelope,
  signDetached,
  verifyDetached,
  DIDDocumentSchema,
  SignedEnvelopeSchema,
  VerificationMethodSchema,
  type DIDDocument,
  type SignedEnvelope,
  type KeyPair,
} from './did.js';

export {
  createKey,
  loadKey,
  keystoreExists,
  type KeystoreHandle,
} from './keystore.js';
