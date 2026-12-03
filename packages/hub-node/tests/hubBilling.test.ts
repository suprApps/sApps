// startHub runs the billing close on its own.
import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { createHub, transitionHubStatus, createStubPaymentProcessor, type PaymentProcessor } from "@sapps/hub-tenancy";
import { billingEvents, hubUsers } from "@sapps/hub-tenancy/db";
import { startHub, InvalidHubConfig, type Hub, type HubConfig } from "../src/index.js";

const PASS = "correct horse battery staple";
const cleanup: string[] = [];
const running: Hub[] = [];
afterEach(async () => {
  while (running.length) await running.pop()!.stop();
  while (cleanup.length) rmSync(cleanup.pop()!, { recursive: true, force: true });
});
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), "sapps-bill-"));
  cleanup.push(d);
  return d;
};
const dirs = () => ({ dataDir: join(tmp(), "data"), keystoreDir: join(tmp(), "keys") });
const base = (d: ReturnType<typeof dirs>): HubConfig => ({
  hubId: "mill", vertical: "Manufacturer", ...d, passphrase: PASS, createKeyIfMissing: true, transport: async () => {},
});
const until = async (check: () => boolean, ms = 5_000) => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 25));
  }
};

/** Provision an active Hub record, created two months ago, with one user. */
function provision(hub: Hub, tenancyId: string) {
  const created = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth() - 2, 10));
  const record = createHub(hub.tenancyDb, { name: "Mill", vertical: "Manufacturer" }, { issueDid: () => ({ did: hub.did }), now: created });
  hub.tenancyDb.$client.prepare("UPDATE hubs SET hub_id = ? WHERE hub_id = ?").run(tenancyId, record.hubId);
  hub.tenancyDb.$client.prepare("UPDATE hubs SET seat_blocks_purchased = 1 WHERE hub_id = ?").run(tenancyId);
  transitionHubStatus(hub.tenancyDb, tenancyId, "active", created);
  hub.tenancyDb.insert(hubUsers).values({ did: hub.did, hubId: tenancyId, name: "Owner", role: "owner", status: "active", addedAt: created.toISOString(), deactivatedAt: null }).run();
}
const kindsOf = (hub: Hub, id: string) =>
  hub.tenancyDb.select().from(billingEvents).all().filter((e) => e.hubId === id).map((e) => e.eventType);
const closes = (hub: Hub, id: string) => kindsOf(hub, id).filter((k) => k === "ChargeSubmitted").length;

describe("startHub billing", () => {
  it("bad billing settings stop startup before anything is created", async () => {
    const d = dirs();
    const processor = createStubPaymentProcessor();
    await expect(startHub({ ...base(d), billing: { hubId: "nope", paymentProcessor: processor } })).rejects.toThrow(InvalidHubConfig);
    await expect(startHub({ ...base(d), billing: { hubId: randomUUID(), paymentProcessor: {} as PaymentProcessor } })).rejects.toThrow(/charge/);
    await expect(startHub({ ...base(d), billing: { hubId: randomUUID(), paymentProcessor: processor, intervalMs: 10 } })).rejects.toThrow(/intervalMs/);
    expect(existsSync(d.dataDir)).toBe(false);
    expect(existsSync(d.keystoreDir)).toBe(false);
  });

  it("without `billing`, nothing is billed and `hub.billing` is null", async () => {
    const hub = await startHub(base(dirs()));
    running.push(hub);
    expect(hub.billing).toBeNull();
  });

  it("closes and charges the two finished months once the Hub is provisioned, and only once", async () => {
    const id = randomUUID();
    const processor = createStubPaymentProcessor();
    const hub = await startHub({ ...base(dirs()), billing: { hubId: id, paymentProcessor: processor } });
    running.push(hub);
    provision(hub, id);

    await hub.billing!.runNow();
    expect(closes(hub, id)).toBe(2);
    expect(processor.charges.map((c) => c.amountZAR)).toEqual([100, 100]);

    await hub.billing!.runNow();
    expect(processor.charges).toHaveLength(2);
  });

  it("a Hub restarted after being off catches up on start, without being asked", async () => {
    const d = dirs();
    const id = randomUUID();
    const first = await startHub({ ...base(d) });
    provision(first, id);
    await first.stop();

    const processor = createStubPaymentProcessor();
    const second = await startHub({ ...base(d), createKeyIfMissing: false, billing: { hubId: id, paymentProcessor: processor } });
    running.push(second);
    await until(() => closes(second, id) === 2);
    expect(processor.charges).toHaveLength(2);
  });

  it("a processor that fails: each month is recorded as ChargeFailed for a later retry, and the Hub keeps running", async () => {
    const id = randomUUID();
    const down: PaymentProcessor = { async charge() { throw new Error("processor down"); } };
    const hub = await startHub({ ...base(dirs()), billing: { hubId: id, paymentProcessor: down } });
    running.push(hub);
    provision(hub, id);
    await hub.billing!.runNow();
    // A failed charge is written as ChargeFailed and retried later; it is a result, not a crash.
    const kinds = kindsOf(hub, id);
    expect(kinds.filter((k) => k === "ChargeFailed")).toHaveLength(2);
    expect(kinds.filter((k) => k === "ChargeSubmitted")).toHaveLength(0);
  });

  it("stop() stops billing before the databases close", async () => {
    const id = randomUUID();
    const hub = await startHub({ ...base(dirs()), billing: { hubId: id, paymentProcessor: createStubPaymentProcessor() } });
    provision(hub, id);
    const scheduler = hub.billing!;
    await hub.stop();
    await expect(scheduler.runNow()).resolves.toBeUndefined(); // stopped: does nothing, does not touch the closed database
  });
});
