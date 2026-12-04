// TASK-TEN-030 benchmark. Run: pnpm -F @sapps/hub-tenancy bench
// Target: seat cap enforcement < 10 ms. The pass/fail check is in tests/hardening.test.ts (CI).
import { bench, describe } from "vitest";
import { eq } from "drizzle-orm";
import { createHubDb } from "../src/db/client.js";
import { runMigrations } from "../src/db/migrations.js";
import { hubs } from "../src/db/schema.js";
import { createHub } from "../src/lifecycle/provisioning.js";
import { inviteUser, getActiveCount } from "../src/seats/service.js";
import { checkSeatCap } from "../src/seats/enforcement.js";
import { generateKeyPair, publicKeyToDID } from "@sapps/p2p-core-src/identity/did.js";

const db = createHubDb(":memory:");
runMigrations(db);
const hubId = createHub(db, { name: "Mill", vertical: "Manufacturer" }, { issueDid: () => ({ did: publicKeyToDID(generateKeyPair().publicKey) }) }).hubId;
db.update(hubs).set({ seatBlocksPurchased: 1_000_000 }).where(eq(hubs.hubId, hubId)).run();
for (let i = 0; i < 500; i++) inviteUser(db, hubId, { did: `did:key:z6MkSeed${i}`, name: "U", role: "staff" });
let n = 0;

describe("seat cap", () => {
  bench("checkSeatCap (pure)", () => {
    checkSeatCap(499, 100);
  });
  bench("getActiveCount, 500+ users", () => {
    getActiveCount(db, hubId);
  });
  bench("inviteUser with the cap check", () => {
    inviteUser(db, hubId, { did: `did:key:z6MkBench${n++}`, name: "U", role: "staff" });
  });
});
