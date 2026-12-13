import { publicKeyFromRaw } from "@libp2p/crypto/keys";
import type { Ed25519PrivateKey, PrivateKey } from "@libp2p/interface";
import type { Signer } from "../identity/did.js";

/**
 * Make a libp2p identity from a hub Signer (for example the keystore handle). The private key is
 * never copied: libp2p calls `sign`, and reading `raw` is an error. The PeerId is derived from
 * the same Ed25519 public key as the hub's did:key.
 */
export function libp2pKeyFromSigner(signer: Signer): Ed25519PrivateKey {
  const publicKey = publicKeyFromRaw(signer.publicKey) as Ed25519PrivateKey["publicKey"];
  const key = {
    type: "Ed25519" as const,
    publicKey,
    sign: (data: Uint8Array | { subarray(): Uint8Array }) => signer.sign(data instanceof Uint8Array ? data : data.subarray()),
    equals: (other?: PrivateKey) => other !== undefined && other.type === "Ed25519" && publicKey.equals(other.publicKey),
    get raw(): Uint8Array {
      throw new Error("the private key is held by the keystore and cannot be read");
    },
  };
  return key as unknown as Ed25519PrivateKey;
}
