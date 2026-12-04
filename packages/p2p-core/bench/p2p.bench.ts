// TASK-P2P-041 benchmarks. Run: pnpm -F @sapps/p2p-core bench
// Pass/fail for the steering targets (B2B round trip < 500 ms, DHT discovery < 2 s on the LAN)
// is in tests/hardening.test.ts, which runs in CI. These measure the CPU-side costs.
import { bench, describe } from "vitest";
import { randomUUID } from "node:crypto";
import { generateKeyPair, keyPairSigner, publicKeyToDID, signPayloadWith, verifyEnvelope } from "../src/identity/did.js";
import { validateB2BMessage } from "../src/messaging/schema.js";
import type { B2BTransaction } from "@sapps/shared-schemas";

const signer = keyPairSigner(generateKeyPair());
const from = publicKeyToDID(signer.publicKey);
const to = publicKeyToDID(generateKeyPair().publicKey);
const message = {
  "@context": "https://sApps.io/vocab/v1", type: "B2BTransaction", transactionId: randomUUID(), fromHub: from, toHub: to,
  vertical: "Farm", module: "P2P", payload: { lines: Array.from({ length: 50 }, (_, i) => ({ sku: `S${i}`, qty: i })) },
  signedBy: `${from}#${from.slice("did:key:".length)}`, timestamp: new Date().toISOString(),
} as B2BTransaction;
const envelope = signPayloadWith(signer, message);

describe("P2P message path", () => {
  bench("validate a B2B message (50 lines)", () => {
    validateB2BMessage(message);
  });
  bench("sign a B2B message", () => {
    signPayloadWith(signer, message);
  });
  bench("verify a signed envelope", () => {
    verifyEnvelope(envelope);
  });
});
