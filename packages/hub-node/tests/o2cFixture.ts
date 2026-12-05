// Test fixture (TASK-UI-023): a dispatched-in-part order with an invoice amended twice, and a lease.
import { randomUUID } from "node:crypto";
import { inventory, type ErpDb } from "@sapps/erp-domain/db";
import { amendInvoice, confirmOrder, createSalesOrder, dispatchOrder, generateInvoice, saveSalesOrder } from "@sapps/erp-domain";

export function seedSales(db: ErpDb, amendedBy: string): { orderId: string; invoiceId: string; leaseId: string } {
  db.insert(inventory).values({ id: `inv-${randomUUID()}`, hubId: "mill", sku: "CHAIR", description: "Chair", qtyOnHand: 50, unit: "ea", updatedAt: "x" }).run();
  const lineId = randomUUID();
  const o = createSalesOrder({ id: randomUUID(), hubId: "mill", customerRef: "Cafe Rosa", currency: "ZAR", now: new Date("2026-11-01T00:00:00.000Z"), lines: [{ id: lineId, sku: "CHAIR", description: "Chair", quantity: 10, unitPriceMinor: 12_000 }] });
  saveSalesOrder(db, o);
  confirmOrder(db, o.id, { vertical: "Manufacturer" });
  dispatchOrder(db, o.id, { lines: [{ orderLineId: lineId, quantity: 4 }], dispatchedBy: amendedBy }, { newId: randomUUID });
  const inv = generateInvoice(db, o.id, { newId: randomUUID, invoiceNumber: `SI-${randomUUID().slice(0, 6)}` });
  amendInvoice(db, inv.id, { invoiceLineId: inv.lines[0]!.id, field: "price", newValue: 11_000, reason: "Loyalty discount", amendedBy }, { newId: randomUUID });
  const lease = createSalesOrder({
    id: randomUUID(), hubId: "mill", customerRef: "Tenant 4B", currency: "ZAR", now: new Date("2026-11-02T00:00:00.000Z"),
    lines: [{ id: randomUUID(), sku: "UNIT-4B", description: "Flat 4B", quantity: 12, unitPriceMinor: 850_000 }],
    lease: { leaseStartDate: "2027-01-01", leaseEndDate: "2027-12-31", monthlyRentZAR: 850_000 },
  });
  saveSalesOrder(db, lease);
  return { orderId: o.id, invoiceId: inv.id, leaseId: lease.id };
}
