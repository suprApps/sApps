// Test fixture (TASK-UI-022): one received PO whose invoice bills a higher price, so one open exception.
import { randomUUID } from "node:crypto";
import { inventory, type ErpDb } from "@sapps/erp-domain/db";
import { createPO, lineTotalMinor, receiveGoods, recordInvoice, savePurchaseOrder, STRICT_TOLERANCE } from "@sapps/erp-domain";

export const SUPPLIER = "did:key:z6MkpTHR8VNsBxYAAWHut2Geadd9jSwuBV8xRoAnwWsdvktH";
const RECEIVER = "did:key:z6MkhaXgBZDvotDkL5257faiztiGiC2QtKLGpbnnEGta2doK";
const NOW = new Date("2026-12-01T10:00:00.000Z");

export function seedPoWithException(db: ErpDb): { poId: string; exceptionId: string } {
  db.insert(inventory).values({ id: `inv-${randomUUID()}`, hubId: "farm", sku: "SEED", description: "Seed", unit: "ea", updatedAt: "x" }).run();
  const lineId = randomUUID();
  const po = createPO({ id: randomUUID(), hubId: "farm", supplierDid: SUPPLIER, currency: "ZAR", now: NOW, lines: [{ id: lineId, sku: "SEED", description: "Seed", quantity: 10, unitPriceMinor: 2_500 }] });
  savePurchaseOrder(db, { ...po, status: "acknowledged" });
  receiveGoods(db, { id: randomUUID(), poId: po.id, receivedBy: RECEIVER, receivedAt: "2026-12-05T08:00:00.000Z", lines: [{ id: randomUUID(), poLineId: lineId, received: 10 }] }, { newId: randomUUID, now: NOW });
  const { exceptions } = recordInvoice(db, {
    id: randomUUID(), poId: po.id, supplierDid: SUPPLIER, invoiceNumber: `INV-${randomUUID().slice(0, 6)}`, currency: "ZAR", totalMinor: lineTotalMinor(10, 2_600),
    issuedAt: "2026-12-06T00:00:00.000Z", createdAt: "2026-12-06T00:00:00.000Z", lines: [{ id: randomUUID(), poLineId: lineId, quantity: 10, unitPriceMinor: 2_600 }],
  }, { tolerance: STRICT_TOLERANCE, newId: randomUUID, now: NOW });
  return { poId: po.id, exceptionId: exceptions[0]!.id };
}
