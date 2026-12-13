/**
 * DID generation, rotation, and signature verification.
 *
 * Scheme: did:key using Ed25519 keys encoded as multibase (base58btc).
 * Replaces daup-core-p2p crypto.ts (node:crypto → @noble/curves).
 * Reference: https://w3c-ccg.github.io/did-method-key/
 *
 * Encoding: multiformats/bases/base58 handles the multibase 'z' prefix + base58btc
 * encoding correctly, including leading-zero bytes and exact round-trips.
 */

import { ed25519 } from '@noble/curves/ed25519';
import { sha512 } from '@noble/hashes/sha512';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils';
import { base58btc } from 'multiformats/bases/base58';
import { z } from 'zod';

// ── Multicodec prefix for Ed25519 public keys (varint 0xed01) ───────────────
const ED25519_MULTICODEC = new Uint8Array([0xed, 0x01]);

// ── Core types ───────────────────────────────────────────────────────────────

export const VerificationMethodSchema = z.object({
  id: z.string(),
  type: z.literal('Ed25519VerificationKey2020'),
  controller: z.string(),
  publicKeyMultibase: z.string(),
});

export const DIDDocumentSchema = z.object({
  '@context': z.literal('https://www.w3.org/ns/did/v1'),
  id: z.string().startsWith('did:key:'),
  verificationMethod: z.array(VerificationMethodSchema).min(1),
  authentication: z.array(z.string()),
  service: z.array(
    z.object({
      id: z.string(),
      type: z.literal('sAppsHub'),
      serviceEndpoint: z.string(),
    })
  ),
});

export type DIDDocument = z.infer<typeof DIDDocumentSchema>;

export const SignedEnvelopeSchema = z.object({
  payload: z.string(),       // JSON string of the message body
  signedBy: z.string(),      // DID key reference  "did:key:z...#z..."
  signature: z.string(),     // hex-encoded Ed25519 signature over SHA-512(payload)
  timestamp: z.string(),     // ISO-8601
  nonce: z.string(),         // 16-byte random hex; replay-protection
});

export type SignedEnvelope = z.infer<typeof SignedEnvelopeSchema>;

export type KeyPair = {
  privateKey: Uint8Array;  // 32 bytes — NEVER expose outside keystore
  publicKey: Uint8Array;   // 32 bytes
};

// ── Helpers ──────────────────────────────────────────────────────────────────

/** Prepend Ed25519 multicodec prefix to public key bytes. */
function withMulticodec(publicKey: Uint8Array): Uint8Array {
  const result = new Uint8Array(ED25519_MULTICODEC.length + publicKey.length);
  result.set(ED25519_MULTICODEC);
  result.set(publicKey, ED25519_MULTICODEC.length);
  return result;
}

// ── DID utilities ────────────────────────────────────────────────────────────

/**
 * Encode a raw Ed25519 public key as a did:key DID string.
 * base58btc.encode produces the multibase-prefixed string (starts with 'z').
 * Result: "did:key:" + "z" + base58(0xed 0x01 + publicKey)
 */
export function publicKeyToDID(publicKey: Uint8Array): string {
  return `did:key:${base58btc.encode(withMulticodec(publicKey))}`;
}

/** The DID of a libp2p peer whose id was proven by the Noise handshake. Null for a peer with no Ed25519 key. */
export function didOfPeerId(peerId: { type: string; publicKey?: { raw: Uint8Array } }): string | null {
  if (peerId.type !== "Ed25519" || !peerId.publicKey) return null;
  return publicKeyToDID(peerId.publicKey.raw);
}

/**
 * Extract raw public key bytes from a did:key DID string.
 * base58btc.decode handles the leading 'z' multibase prefix.
 */
export function didToPublicKey(did: string): Uint8Array {
  if (!did.startsWith('did:key:z')) {
    throw new Error(`Not a did:key DID: ${did}`);
  }
  // Strip "did:key:" (8 chars) — the remainder is "z..." which base58btc.decode handles.
  const multicodec = base58btc.decode(did.slice('did:key:'.length));
  if (multicodec[0] !== 0xed || multicodec[1] !== 0x01) {
    throw new Error(`DID does not use Ed25519 multicodec prefix: ${did}`);
  }
  return multicodec.slice(2);
}

/** True for a well-formed Ed25519 did:key (the form this package writes). */
export function isDidKey(did: unknown): did is string {
  if (typeof did !== 'string' || did.length > 200) return false;
  try {
    return publicKeyToDID(didToPublicKey(did)) === did;
  } catch {
    return false;
  }
}

/** Generate a new Ed25519 keypair. */
export function generateKeyPair(): KeyPair {
  const privateKey = ed25519.utils.randomPrivateKey();
  const publicKey = ed25519.getPublicKey(privateKey);
  return { privateKey, publicKey };
}

/** Build a minimal DID document from a public key + optional service endpoint. */
export function buildDIDDocument(
  publicKey: Uint8Array,
  serviceEndpoint?: string
): DIDDocument {
  const did = publicKeyToDID(publicKey);
  // Key fragment: the multibase-encoded portion of the DID (everything after "did:key:")
  const keyFragment = did.slice('did:key:'.length);
  const keyId = `${did}#${keyFragment}`;
  const doc: DIDDocument = {
    '@context': 'https://www.w3.org/ns/did/v1',
    id: did,
    verificationMethod: [
      {
        id: keyId,
        type: 'Ed25519VerificationKey2020',
        controller: did,
        // publicKeyMultibase = multibase base58btc of the multicodec-prefixed public key
        publicKeyMultibase: base58btc.encode(withMulticodec(publicKey)),
      },
    ],
    authentication: [keyId],
    service: serviceEndpoint
      ? [{ id: `${did}#hub`, type: 'sAppsHub', serviceEndpoint }]
      : [],
  };
  return DIDDocumentSchema.parse(doc);
}

// ── Sign / Verify ────────────────────────────────────────────────────────────

function randomHex(bytes: number): string {
  return bytesToHex(ed25519.utils.randomPrivateKey().slice(0, bytes));
}

/**
 * Something that can sign for a Hub without exposing the private key.
 * A keystore handle (`loadKey` / `createKey`) is a Signer; so is `keyPairSigner(kp)` for tests.
 * `sign` takes the bytes to sign (already hashed by the caller) and returns an Ed25519 signature.
 */
export type Signer = {
  readonly publicKey: Uint8Array;
  sign(message: Uint8Array): Uint8Array;
};

/** Wrap a raw key pair as a Signer. For tests and tools only; Hubs use the keystore handle. */
export function keyPairSigner(kp: { privateKey: Uint8Array; publicKey: Uint8Array }): Signer {
  return { publicKey: kp.publicKey, sign: (message) => ed25519.sign(message, kp.privateKey) };
}

/** Sign an arbitrary payload with a raw key pair. Prefer signPayloadWith + a keystore handle. */
export function signPayload(
  payload: unknown,
  privateKey: Uint8Array,
  publicKey: Uint8Array
): SignedEnvelope {
  return signPayloadWith(keyPairSigner({ privateKey, publicKey }), payload);
}

/**
 * Sign an arbitrary payload with a Signer.
 * Signature covers SHA-512(payload || nonce || timestamp) to bind all three.
 */
export function signPayloadWith(signer: Signer, payload: unknown): SignedEnvelope {
  const did = publicKeyToDID(signer.publicKey);
  const keyId = `${did}#${did.slice('did:key:'.length)}`;
  const payloadStr = JSON.stringify(payload);
  const nonce = randomHex(16);
  const timestamp = new Date().toISOString();
  const message = sha512(
    new TextEncoder().encode(payloadStr + nonce + timestamp)
  );
  const signature = signer.sign(message);
  return {
    payload: payloadStr,
    signedBy: keyId,
    signature: bytesToHex(signature),
    timestamp,
    nonce,
  };
}

/**
 * Verify a SignedEnvelope.
 * Returns the parsed payload on success, throws on any failure.
 */
export function verifyEnvelope(envelope: SignedEnvelope): unknown {
  const { payload, signedBy, signature, timestamp, nonce } =
    SignedEnvelopeSchema.parse(envelope);

  // Extract DID from key reference  "did:key:z...#z..."
  const did = signedBy.split('#')[0];
  const publicKey = didToPublicKey(did);

  const message = sha512(
    new TextEncoder().encode(payload + nonce + timestamp)
  );
  const sigBytes = hexToBytes(signature);
  const valid = ed25519.verify(sigBytes, message, publicKey);
  if (!valid) {
    throw new Error(`SignatureInvalid: envelope signed by ${signedBy}`);
  }
  return JSON.parse(payload);
}

// ── Detached signatures ───────────────────────────────────────────────────────

/**
 * Sign a message without wrapping it in an envelope. Used for documents that are
 * stored and forwarded by other Hubs (e.g. custody events), where the signature
 * must stay valid no matter who relays it.
 *
 * `domain` separates uses of the same key: a signature made for one domain never
 * verifies in another. The signed bytes are SHA-512("<domain length>:<domain>:<message>"); the
 * length prefix makes every (domain, message) pair map to different bytes.
 * Returns the 64-byte Ed25519 signature as hex.
 */
export function signDetachedWith(signer: Signer, domain: string, message: string): string {
  const digest = sha512(new TextEncoder().encode(`${domain.length}:${domain}:${message}`));
  return bytesToHex(signer.sign(digest));
}

/** Same as signDetachedWith, with a raw private key. Prefer signDetachedWith + a keystore handle. */
export function signDetached(domain: string, message: string, privateKey: Uint8Array): string {
  const digest = sha512(new TextEncoder().encode(`${domain.length}:${domain}:${message}`));
  return bytesToHex(ed25519.sign(digest, privateKey));
}

/**
 * Check a detached signature against the key inside a `did:key` DID.
 * Returns false (never throws) for a wrong signature, a malformed signature,
 * or a DID that is not a valid Ed25519 `did:key`.
 */
export function verifyDetached(domain: string, did: string, message: string, signatureHex: string): boolean {
  try {
    if (!/^[0-9a-f]{128}$/.test(signatureHex)) return false;
    const digest = sha512(new TextEncoder().encode(`${domain.length}:${domain}:${message}`));
    return ed25519.verify(hexToBytes(signatureHex), digest, didToPublicKey(did));
  } catch {
    return false;
  }
}
