/**
 * Custody-event signing, backed by the Hub's keystore key.
 *
 * erp-domain holds no keys: it asks for a `sign` function and a `verify` function.
 * These are those functions. The private key stays inside the keystore handle; only
 * the handle's `sign` is called.
 */

import { signDetachedWith, verifyDetached, type Signer } from "@sapps/p2p-core";
import { CUSTODY_SIGNING_DOMAIN, type CustodySigner, type CustodyVerifier } from "@sapps/erp-domain";

/** Signs custody events with the Hub's key. */
export const custodySignerFor = (signer: Signer): CustodySigner => (message) =>
  signDetachedWith(signer, CUSTODY_SIGNING_DOMAIN, message);

/** Checks that a custody event was signed by the Hub named in it. */
export const verifyCustodySignature: CustodyVerifier = (did, message, signature) =>
  verifyDetached(CUSTODY_SIGNING_DOMAIN, did, message, signature);
