// P2I: evaluateInvoice, approval status, tolerance schema
import { describe, it, expect } from "vitest";
import { randomUUID } from "node:crypto";
import { generateKeyPair, publicKeyToDID } from "@sapps/p2p-core-src/identity/did.js";
import {
  createPO, evaluateInvoice, approvalStatusFor, MatchToleranceSchema, EvaluateInvoiceInputSchema,
  InvoiceEvaluationSchema, INVOICE_APPROVAL_STATUSES,
} from "../src/index.js";

const NOW = new Date("2026-12-01T10:00:00.000Z");
const SUPPLIER = publicKeyToDID(generateKeyPair().publicKey);
const BUYER = publicKeyToDID(generateKeyPair().publicKey);
const L1 = randomUUID();
const ctx = { newId: () => randomUUID(), now: NOW };

const po = createPO({
  id: randomUUID(), hubId: "farm", supplierDid: SUPPLIER, currency: "ZAR", now: NOW,
  lines: [{ id: L1, sku: "SEED", description: "Seed", quantity: 100, unitPriceMinor: 1000 }],
});
const grn = (received: number) => ({
  id: randomUUID(), poId: po.id, receivedBy: BUYER, receivedAt: "2026-12-02T08:00:00.000Z",
  lines: [{ id: randomUUID(), poLineId: L1, received }],
});
const invoice = (quantity: number, unitPriceMinor: number, over: Record<string, unknown> = {}) => ({
  id: randomUUID(), poId: po.id, supplierDid: SUPPLIER, invoiceNumber: "INV-1", currency: "ZAR",
  totalMinor: Math.round(quantity * unitPriceMinor), issuedAt: "2026-12-03T08:00:00.000Z",
  createdAt: "2026-12-03T08:00:00.000Z", lines: [{ id: randomUUID(), poLineId: L1, quantity, unitPriceMinor }], ...over,
});

describe("evaluateInvoice", () => {
  it("is approval_ready when PO, receipt and invoice agree", () => {
    const r = evaluateInvoice({ po, grns: [grn(100)], invoice: invoice(100, 1000) }, ctx);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.evaluation.status).toBe("approval_ready");
    expect(r.evaluation.matched).toBe(true);
    expect(r.evaluation.lines[0]).toMatchObject({ receivedQty: 100, priceVarianceMinor: 0, exceptionFields: [] });
    expect(InvoiceEvaluationSchema.safeParse(r.evaluation).success).toBe(true);
  });

  it("raises a quantity exception when billed more than received", () => {
    const r = evaluateInvoice({ po, grns: [grn(80)], invoice: invoice(100, 1000) }, ctx);
    if (!r.ok) throw new Error("expected ok");
    expect(r.evaluation.status).toBe("exceptions_open");
    expect(r.evaluation.lines[0]!.exceptionFields).toEqual(["quantity"]);
  });

  it("raises a price exception and reports the variance in minor units", () => {
    const r = evaluateInvoice({ po, grns: [grn(100)], invoice: invoice(100, 1100) }, ctx);
    if (!r.ok) throw new Error("expected ok");
    expect(r.evaluation.lines[0]).toMatchObject({ exceptionFields: ["price"], priceVarianceMinor: 10000 });
  });

  it("accepts differences inside the tolerance", () => {
    const tolerance = { quantityPct: 0.05, pricePct: 0.02 };
    const r = evaluateInvoice({ po, grns: [grn(98)], invoice: invoice(100, 1010), tolerance }, ctx);
    if (!r.ok) throw new Error("expected ok");
    expect(r.evaluation.status).toBe("approval_ready");
  });

  it("rejects differences outside the tolerance", () => {
    const tolerance = { quantityPct: 0.01, pricePct: 0.01 };
    const r = evaluateInvoice({ po, grns: [grn(98)], invoice: invoice(100, 1100), tolerance }, ctx);
    if (!r.ok) throw new Error("expected ok");
    expect(r.evaluation.exceptions).toHaveLength(2);
  });

  it("returns invalid_input for malformed data and a bad tolerance", () => {
    const bad = evaluateInvoice({ po, grns: [], invoice: { nope: 1 } }, ctx);
    expect(bad).toMatchObject({ ok: false, code: "invalid_input" });
    const neg = evaluateInvoice({ po, grns: [grn(100)], invoice: invoice(100, 1000), tolerance: { quantityPct: -1, pricePct: 0 } }, ctx);
    expect(neg).toMatchObject({ ok: false, code: "invalid_input" });
  });

  it("returns no_goods_receipt when nothing was received", () => {
    expect(evaluateInvoice({ po, grns: [], invoice: invoice(100, 1000) }, ctx)).toMatchObject({ ok: false, code: "no_goods_receipt" });
  });

  it("returns invalid_invoice for the wrong PO, currency or line", () => {
    const wrongPo = evaluateInvoice({ po, grns: [grn(100)], invoice: invoice(100, 1000, { poId: randomUUID(), currency: "USD" }) }, ctx);
    expect(wrongPo).toMatchObject({ ok: false, code: "invalid_invoice" });
    if (!wrongPo.ok) expect(wrongPo.errors.length).toBe(2);
    const wrongLine = invoice(100, 1000, { lines: [{ id: randomUUID(), poLineId: randomUUID(), quantity: 100, unitPriceMinor: 1000 }] });
    expect(evaluateInvoice({ po, grns: [grn(100)], invoice: wrongLine }, ctx)).toMatchObject({ ok: false, code: "invalid_invoice" });
  });
});

describe("approvalStatusFor", () => {
  it("ranks open over disputed over resolved", () => {
    expect(approvalStatusFor([], false)).toBe("awaiting_receipt");
    expect(approvalStatusFor([{ status: "disputed" }, { status: "open" }], true)).toBe("exceptions_open");
    expect(approvalStatusFor([{ status: "disputed" }, { status: "resolved" }], true)).toBe("disputed");
    expect(approvalStatusFor([{ status: "resolved" }], true)).toBe("approval_ready");
    expect(approvalStatusFor([], true)).toBe("approval_ready");
    expect(INVOICE_APPROVAL_STATUSES).toHaveLength(4);
  });
});

describe("schemas", () => {
  it("MatchToleranceSchema accepts valid and rejects invalid", () => {
    expect(MatchToleranceSchema.safeParse({ quantityPct: 0.02, pricePct: 0 }).success).toBe(true);
    expect(MatchToleranceSchema.safeParse({ quantityPct: 2, pricePct: 0 }).success).toBe(false);
    expect(MatchToleranceSchema.safeParse({ quantityPct: 0, pricePct: 0, extra: 1 }).success).toBe(false);
  });
  it("EvaluateInvoiceInputSchema defaults to strict tolerance", () => {
    const p = EvaluateInvoiceInputSchema.parse({ po, grns: [], invoice: invoice(1, 1) });
    expect(p.tolerance).toEqual({ quantityPct: 0, pricePct: 0 });
  });
});
