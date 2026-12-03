// Test helper: hub identities that sign and verify custody events with real Ed25519 keys.
import { signDetached, verifyDetached, generateKeyPair, publicKeyToDID } from "@sapps/p2p-core-src/identity/did.js";
import { CUSTODY_SIGNING_DOMAIN } from "../../src/supply-chain/schemas.js";

export type Identity = ReturnType<typeof makeIdentity>;

export function makeIdentity() {
  const key = generateKeyPair();
  const did = publicKeyToDID(key.publicKey);
  return {
    key,
    did,
    sign: (message: string) => signDetached(CUSTODY_SIGNING_DOMAIN, message, key.privateKey),
  };
}

export const verify = (did: string, message: string, signature: string): boolean =>
  verifyDetached(CUSTODY_SIGNING_DOMAIN, did, message, signature);
