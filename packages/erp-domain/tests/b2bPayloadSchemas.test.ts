// Direct valid/invalid parse tests for the three B2B payload schemas first covered only indirectly.
import { describe, it, expect } from "vitest";
import { randomUUID } from "node:crypto";
import { PoPayloadSchema, AckPayloadSchema } from "../src/procure-to-pay/inbound.js";
import { HistoryPayload } from "../src/supply-chain/tracking.js";

describe("PoPayloadSchema", () => {
  it("accepts a PurchaseOrder wrapper", () => {
    expect(PoPayloadSchema.safeParse({ kind: "PurchaseOrder", purchaseOrder: {} }).success).toBe(true);
  });
  it("rejects a wrong kind", () => {
    expect(PoPayloadSchema.safeParse({ kind: "PurchaseOrderAck", purchaseOrder: {} }).success).toBe(false);
    expect(PoPayloadSchema.safeParse(null).success).toBe(false);
  });
});

describe("AckPayloadSchema", () => {
  it("accepts a PurchaseOrderAck with a uuid poId", () => {
    expect(AckPayloadSchema.safeParse({ kind: "PurchaseOrderAck", poId: randomUUID() }).success).toBe(true);
  });
  it("rejects a bad poId or wrong kind", () => {
    expect(AckPayloadSchema.safeParse({ kind: "PurchaseOrderAck", poId: "nope" }).success).toBe(false);
    expect(AckPayloadSchema.safeParse({ kind: "PurchaseOrder", poId: randomUUID() }).success).toBe(false);
  });
});

describe("HistoryPayload", () => {
  it("accepts a ShipmentHistory with events", () => {
    expect(HistoryPayload.safeParse({ kind: "ShipmentHistory", shipmentId: randomUUID(), events: [{}] }).success).toBe(true);
  });
  it("rejects a bad shipmentId, missing events or wrong kind", () => {
    expect(HistoryPayload.safeParse({ kind: "ShipmentHistory", shipmentId: "x", events: [] }).success).toBe(false);
    expect(HistoryPayload.safeParse({ kind: "ShipmentHistory", shipmentId: randomUUID() }).success).toBe(false);
    expect(HistoryPayload.safeParse({ kind: "ShipmentEvent", shipmentId: randomUUID(), events: [] }).success).toBe(false);
  });
});
