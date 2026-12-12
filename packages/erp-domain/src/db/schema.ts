// ERP Domain — drizzle-orm SQLite schema
// Each Hub's ERP state is a PRIVATE SQLite database. No cross-Hub DB access.
// Cross-Hub data arrives only via signed B2B messages (never overwrites rows directly).
// TASK-ERP-001

import { sqliteTable, text, integer, real, blob, index, check, uniqueIndex, unique, primaryKey, foreignKey, type AnySQLiteColumn } from "drizzle-orm/sqlite-core";
import { sql } from "drizzle-orm";

// ─────────────────────────────────────────────────────────────────────────────
// SHARED / FOUNDATION
// ─────────────────────────────────────────────────────────────────────────────

/** Outbound B2B event queue — matches the OutboxEvent pattern from daup-property.
 *  Idempotency key prevents duplicates on retry. */
export const outboundB2BQueue = sqliteTable("outbound_b2b_queue", {
  id:             text("id").primaryKey(),
  fromHub:        text("from_hub").notNull(),       // sender DID
  toHub:          text("to_hub").notNull(),          // recipient DID
  module:         text("module").notNull(),           // P2P | O2C | SupplyChain
  transactionId:  text("transaction_id").notNull().unique(),
  payload:        text("payload").notNull(),          // JSON — full B2BTransaction
  status:         text("status").notNull().default("pending"), // pending | sent | failed
  idempotencyKey: text("idempotency_key").notNull().unique(),
  createdAt:      text("created_at").notNull(),
  sentAt:         text("sent_at"),
  failReason:     text("fail_reason"),
});

// ─────────────────────────────────────────────────────────────────────────────
// ORDER-TO-CASH (O2C)
// ─────────────────────────────────────────────────────────────────────────────

/** Sales / purchase orders between two Hubs. */
export const orders = sqliteTable("orders", {
  id:            text("id").primaryKey(),             // UUID
  fromHub:       text("from_hub").notNull(),           // seller DID
  toHub:         text("to_hub").notNull(),             // buyer DID
  vertical:      text("vertical").notNull(),
  status:        text("status").notNull().default("open"), // O2CStatus
  createdAt:     text("created_at").notNull(),
  updatedAt:     text("updated_at").notNull(),
  acceptedAt:    text("accepted_at"),
  completedAt:   text("completed_at"),
}, (t) => ({
  statusIdx: index("orders_status_idx").on(t.status),
  fromHubIdx: index("orders_from_hub_idx").on(t.fromHub),
}));

/** Line items — normalized, never stored as a JSON blob. */
export const orderLines = sqliteTable("order_lines", {
  id:          text("id").primaryKey(),
  orderId:     text("order_id").notNull().references(() => orders.id, { onDelete: "cascade" }),
  sku:         text("sku").notNull(),
  description: text("description").notNull(),
  quantity:    real("quantity").notNull(),
  /** Unit price in minor units (cents ZAR), captured at order creation — immutable. */
  unitPriceMinor: integer("unit_price_minor").notNull(),
  lineTotal:   integer("line_total_minor").notNull(),  // quantity × unitPriceMinor
});

/** Append-only O2C state transition audit log. */
export const orderEvents = sqliteTable("order_events", {
  id:          text("id").primaryKey(),
  orderId:     text("order_id").notNull().references(() => orders.id),
  fromStatus:  text("from_status").notNull(),
  toStatus:    text("to_status").notNull(),
  actorDid:    text("actor_did").notNull(),
  actorRole:   text("actor_role").notNull(),           // fromHub | toHub | system
  note:        text("note"),
  createdAt:   text("created_at").notNull(),
}, (t) => ({
  orderIdx: index("order_events_order_idx").on(t.orderId),
}));

// ─────────────────────────────────────────────────────────────────────────────
// PROCURE-TO-PAY (P2P)
// ─────────────────────────────────────────────────────────────────────────────

export const purchaseOrders = sqliteTable("purchase_orders", {
  id:           text("id").primaryKey(),
  hubId:        text("hub_id").notNull(),              // owning Hub DID
  supplierDid:  text("supplier_did").notNull(),
  status:       text("status").notNull().default("draft"),
  totalMinor:   integer("total_minor").notNull().default(0),
  currency:     text("currency").notNull().default("ZAR"),
  createdAt:    text("created_at").notNull(),
  updatedAt:    text("updated_at").notNull(),
});

export const purchaseOrderLines = sqliteTable("purchase_order_lines", {
  id:             text("id").primaryKey(),
  poId:           text("po_id").notNull().references(() => purchaseOrders.id, { onDelete: "cascade" }),
  sku:            text("sku").notNull(),
  description:    text("description").notNull(),
  quantity:       real("quantity").notNull(),
  unitPriceMinor: integer("unit_price_minor").notNull(),
  lineTotal:      integer("line_total_minor").notNull(),
});

/** Goods Receipt Note — confirms physical receipt of PO goods. */
export const grns = sqliteTable("grns", {
  id:          text("id").primaryKey(),
  poId:        text("po_id").notNull().references(() => purchaseOrders.id),
  receivedBy:  text("received_by").notNull(),          // actor DID
  receivedAt:  text("received_at").notNull(),
  notes:       text("notes"),
});

// ─────────────────────────────────────────────────────────────────────────────
// PLAN-TO-INVENTORY (P2I)
// Verticals: Manufacturer (full), Farm (full), Eatery (partial)
// ─────────────────────────────────────────────────────────────────────────────

export const inventory = sqliteTable("inventory", {
  id:          text("id").primaryKey(),
  hubId:       text("hub_id").notNull(),
  sku:         text("sku").notNull(),
  description: text("description").notNull(),
  /** Quantity on hand — updated by inventory transactions, never mutated directly. */
  qtyOnHand:   real("qty_on_hand").notNull().default(0),
  unit:        text("unit").notNull().default("ea"),   // ea, kg, l, m, etc.
  lotTracked:  integer("lot_tracked", { mode: "boolean" }).notNull().default(false),
  updatedAt:   text("updated_at").notNull(),
}, (t) => ({
  skuIdx: index("inventory_sku_idx").on(t.sku),
}));

/** Append-only inventory transactions — never update qtyOnHand directly. */
export const inventoryTransactions = sqliteTable("inventory_transactions", {
  id:          text("id").primaryKey(),
  inventoryId: text("inventory_id").notNull().references(() => inventory.id),
  kind:        text("kind").notNull(),                 // receipt | issue | adjustment | transfer
  reason:      text("reason").notNull().default("adjustment"), // production | purchase | sale | adjustment | wastage
  qty:         real("qty").notNull(),                  // positive=in, negative=out
  lotId:       text("lot_id"),
  sourceRef:   text("source_ref"),                     // e.g. PO id, production plan id
  actorDid:    text("actor_did").notNull(),
  createdAt:   text("created_at").notNull(),
});
// ── PROCURE-TO-PAY: receipt lines, invoices, three-way-match exceptions ───────
// purchase_orders, purchase_order_lines and grns are defined above. Money is
// integer minor units (cents).

export const grnLines = sqliteTable("grn_lines", {
  id:         text("id").primaryKey(),
  grnId:      text("grn_id").notNull().references(() => grns.id),
  poLineId:   text("po_line_id").notNull().references(() => purchaseOrderLines.id),
  received:   real("received").notNull(),
  lotId:      text("lot_id"),
}, (t) => ({
  grnIdx:       index("grn_lines_grn_idx").on(t.grnId),
  uniqueLine:   unique("grn_lines_grn_po_line_uq").on(t.grnId, t.poLineId),
  receivedPos:  check("grn_lines_received_positive", sql`${t.received} > 0`),
}));

export const supplierInvoices = sqliteTable("supplier_invoices", {
  id:             text("id").primaryKey(),
  poId:           text("po_id").notNull().references(() => purchaseOrders.id),
  supplierDid:    text("supplier_did").notNull(),
  invoiceNumber:  text("invoice_number").notNull(),
  currency:       text("currency").notNull(),
  totalMinor:     integer("total_minor").notNull(),
  issuedAt:       text("issued_at").notNull(),
  createdAt:      text("created_at").notNull(),
}, (t) => ({
  poIdx:        index("supplier_invoices_po_idx").on(t.poId),
  uniqueNumber: unique("supplier_invoices_supplier_number_uq").on(t.supplierDid, t.invoiceNumber),
  totalValid:   check("supplier_invoices_total_nonneg", sql`${t.totalMinor} >= 0`),
}));

export const supplierInvoiceLines = sqliteTable("supplier_invoice_lines", {
  id:             text("id").primaryKey(),
  invoiceId:      text("invoice_id").notNull().references(() => supplierInvoices.id),
  poLineId:       text("po_line_id").notNull().references(() => purchaseOrderLines.id),
  quantity:       real("quantity").notNull(),
  unitPriceMinor: integer("unit_price_minor").notNull(),
}, (t) => ({
  invoiceIdx:   index("supplier_invoice_lines_invoice_idx").on(t.invoiceId),
  uniqueLine:   unique("supplier_invoice_lines_invoice_po_line_uq").on(t.invoiceId, t.poLineId),
  qtyPositive:  check("supplier_invoice_lines_qty_positive", sql`${t.quantity} > 0`),
  priceValid:   check("supplier_invoice_lines_price_nonneg", sql`${t.unitPriceMinor} >= 0`),
}));

export const matchExceptions = sqliteTable("match_exceptions", {
  id:            text("id").primaryKey(),
  poId:          text("po_id").notNull().references(() => purchaseOrders.id),
  grnId:         text("grn_id").notNull().references(() => grns.id),
  invoiceId:     text("invoice_id").notNull().references(() => supplierInvoices.id),
  poLineId:      text("po_line_id").notNull().references(() => purchaseOrderLines.id),
  field:         text("field").notNull(),              // quantity | price
  poValue:       real("po_value").notNull(),
  grnValue:      real("grn_value").notNull(),
  invoiceValue:  real("invoice_value").notNull(),
  status:        text("status").notNull().default("open"), // open | resolved (invoice accepted) | disputed (our figures kept)
  createdAt:     text("created_at").notNull(),
  resolvedAt:    text("resolved_at"),                      // when a person decided (resolved or disputed)
}, (t) => ({
  invoiceIdx:    index("match_exceptions_invoice_idx").on(t.invoiceId),
  statusIdx:     index("match_exceptions_status_idx").on(t.status),
  fieldValid:    check("match_exceptions_field_valid", sql`${t.field} in ('quantity','price')`),
  statusValid:   check("match_exceptions_status_valid", sql`${t.status} in ('open','resolved','disputed')`),
  resolvedValid: check("match_exceptions_resolved_at_valid", sql`(${t.status} = 'open') = (${t.resolvedAt} is null)`),
}));
// ── INBOUND PURCHASE ORDERS (supplier side) ──────────────────────────────────
// A PO received from another Hub is a signed document, stored as received and
// never edited. It is keyed by the AUTHENTICATED sender DID plus the PO id, so
// one Hub cannot collide with or overwrite another Hub's PO ids.

export const inboundPurchaseOrders = sqliteTable("inbound_purchase_orders", {
  buyerDid:    text("buyer_did").notNull(),       // message.fromHub, verified by signature
  poId:        text("po_id").notNull(),
  supplierDid: text("supplier_did").notNull(),    // this Hub
  currency:    text("currency").notNull(),
  totalMinor:  integer("total_minor").notNull(),
  status:      text("status").notNull().default("received"), // received | accepted | rejected
  issuedAt:    text("issued_at").notNull(),       // PO createdAt, as stated by the buyer
  receivedAt:  text("received_at").notNull(),
}, (t) => ({
  pk:          primaryKey({ columns: [t.buyerDid, t.poId] }),
  statusValid: check("inbound_po_status_valid", sql`${t.status} in ('received','accepted','rejected')`),
  totalValid:  check("inbound_po_total_nonneg", sql`${t.totalMinor} >= 0`),
}));

export const inboundPurchaseOrderLines = sqliteTable("inbound_purchase_order_lines", {
  buyerDid:       text("buyer_did").notNull(),
  poId:           text("po_id").notNull(),
  lineId:         text("line_id").notNull(),
  sku:            text("sku").notNull(),
  description:    text("description").notNull(),
  quantity:       real("quantity").notNull(),
  unitPriceMinor: integer("unit_price_minor").notNull(),
  lineTotalMinor: integer("line_total_minor").notNull(),
}, (t) => ({
  pk:     primaryKey({ columns: [t.buyerDid, t.poId, t.lineId] }),
  poFk:   foreignKey({ columns: [t.buyerDid, t.poId], foreignColumns: [inboundPurchaseOrders.buyerDid, inboundPurchaseOrders.poId] }),
  qtyPos: check("inbound_po_lines_qty_positive", sql`${t.quantity} > 0`),
}));

/** A buyer kept its own figures on one of this Hub's invoices (supplier side). Append-only. */
export const inboundInvoiceDisputes = sqliteTable("inbound_invoice_disputes", {
  buyerDid:      text("buyer_did").notNull(),       // message.fromHub, verified by signature
  disputeId:     text("dispute_id").notNull(),      // the buyer's match exception id
  poId:          text("po_id").notNull(),
  invoiceNumber: text("invoice_number").notNull(),
  sku:           text("sku").notNull(),
  field:         text("field").notNull(),           // quantity | price
  poValue:       real("po_value").notNull(),
  grnValue:      real("grn_value").notNull(),
  invoiceValue:  real("invoice_value").notNull(),
  disputedAt:    text("disputed_at").notNull(),     // as stated by the buyer
  receivedAt:    text("received_at").notNull(),
}, (t) => ({
  pk:         primaryKey({ columns: [t.buyerDid, t.disputeId] }),
  poFk:       foreignKey({ columns: [t.buyerDid, t.poId], foreignColumns: [inboundPurchaseOrders.buyerDid, inboundPurchaseOrders.poId] }),
  fieldValid: check("inbound_invoice_disputes_field_valid", sql`${t.field} in ('quantity','price')`),
}));

/** CRDT change log (Automerge). Local changes start `pending` and are replayed to
 *  peers on reconnect; remote changes are stored as `applied`. Rows are never edited
 *  except pending -> sent. Rebuild a document by applying its rows in `seq` order. */
export const crdtChanges = sqliteTable("crdt_changes", {
  seq:       integer("seq").primaryKey({ autoIncrement: true }),
  docId:     text("doc_id").notNull(),               // e.g. "inventory:<inventoryId>"
  hash:      text("hash").notNull().unique(),        // Automerge change hash
  change:    blob("change", { mode: "buffer" }).notNull(),
  origin:    text("origin").notNull(),               // local | remote
  status:    text("status").notNull(),               // pending | sent | applied
  createdAt: text("created_at").notNull(),
  sentAt:    text("sent_at"),
}, (t) => ({
  docIdx:    index("crdt_changes_doc_idx").on(t.docId, t.seq),
  statusIdx: index("crdt_changes_status_idx").on(t.status, t.seq),
  originValid: check("crdt_changes_origin_valid", sql`${t.origin} in ('local','remote')`),
  statusValid: check("crdt_changes_status_valid", sql`${t.status} in ('pending','sent','applied')`),
}));

// ── SALES ORDERS (seller-side fulfilment: order, lease, dispatch, invoice) ────
// Separate from `orders` above, which holds the cross-Hub negotiation lifecycle.
// Money is integer minor units (cents).

export const salesOrders = sqliteTable("sales_orders", {
  id:          text("id").primaryKey(),
  hubId:       text("hub_id").notNull(),
  customerRef: text("customer_ref").notNull(),
  customerDid: text("customer_did"),
  channel:     text("channel"),                // sales channel id; null for an order not taken through a channel
  channelKind: text("channel_kind"),           // web | marketplace | pos | edi | b2b
  externalRef: text("external_ref"),           // the channel's own order reference
  variant:     text("variant").notNull().default("Standard"),   // Standard | Lease
  status:      text("status").notNull().default("draft"),
  currency:    text("currency").notNull(),
  totalMinor:  integer("total_minor").notNull(),
  createdAt:   text("created_at").notNull(),
  updatedAt:   text("updated_at").notNull(),
}, (t) => ({
  statusIdx:    index("sales_orders_status_idx").on(t.status),
  customerIdx:  index("sales_orders_customer_idx").on(t.customerRef),
  // One order per (channel, external reference). Rows with no channel hold NULLs, which never collide.
  channelRefUq: uniqueIndex("sales_orders_channel_ref_uq").on(t.channel, t.externalRef),
  variantValid: check("sales_orders_variant_valid", sql`${t.variant} in ('Standard','Lease')`),
  statusValid:  check("sales_orders_status_valid", sql`${t.status} in ('draft','confirmed','dispatched','invoiced','paid','cancelled')`),
  totalValid:   check("sales_orders_total_nonneg", sql`${t.totalMinor} >= 0`),
}));

export const salesOrderLines = sqliteTable("sales_order_lines", {
  id:             text("id").primaryKey(),
  orderId:        text("order_id").notNull().references(() => salesOrders.id),
  sku:            text("sku").notNull(),
  description:    text("description").notNull(),
  quantity:       real("quantity").notNull(),
  unitPriceMinor: integer("unit_price_minor").notNull(),
  lineTotalMinor: integer("line_total_minor").notNull(),
  position:       integer("position").notNull().default(0),   // order of the line within the order
}, (t) => ({
  orderIdx:   index("sales_order_lines_order_idx").on(t.orderId),
  uniquePos:  unique("sales_order_lines_order_position_uq").on(t.orderId, t.position),
  qtyPos:     check("sales_order_lines_qty_positive", sql`${t.quantity} > 0`),
  priceValid: check("sales_order_lines_price_nonneg", sql`${t.unitPriceMinor} >= 0 and ${t.lineTotalMinor} >= 0`),
}));

/** Lease terms for a sales order whose variant is 'Lease' (Real Estate). */
export const leases = sqliteTable("leases", {
  orderId:        text("order_id").primaryKey().references(() => salesOrders.id),
  leaseStartDate: text("lease_start_date").notNull(),           // YYYY-MM-DD
  leaseEndDate:   text("lease_end_date").notNull(),
  monthlyRentZAR: integer("monthly_rent_zar").notNull(),         // minor units
}, (t) => ({
  datesValid: check("leases_end_after_start", sql`${t.leaseEndDate} > ${t.leaseStartDate}`),
  rentValid:  check("leases_rent_nonneg", sql`${t.monthlyRentZAR} >= 0`),
}));

export const dispatchRecords = sqliteTable("dispatch_records", {
  id:           text("id").primaryKey(),
  orderId:      text("order_id").notNull().references(() => salesOrders.id),
  dispatchedBy: text("dispatched_by").notNull(),
  dispatchedAt: text("dispatched_at").notNull(),
  shipmentId:   text("shipment_id"),
}, (t) => ({
  orderIdx: index("dispatch_records_order_idx").on(t.orderId),
}));

export const dispatchLines = sqliteTable("dispatch_lines", {
  id:          text("id").primaryKey(),
  dispatchId:  text("dispatch_id").notNull().references(() => dispatchRecords.id),
  orderLineId: text("order_line_id").notNull().references(() => salesOrderLines.id),
  quantity:    real("quantity").notNull(),
  lotId:       text("lot_id"),
}, (t) => ({
  dispatchIdx: index("dispatch_lines_dispatch_idx").on(t.dispatchId),
  uniqueLine:  unique("dispatch_lines_dispatch_order_line_uq").on(t.dispatchId, t.orderLineId),
  qtyPos:      check("dispatch_lines_qty_positive", sql`${t.quantity} > 0`),
}));

export const customerInvoices = sqliteTable("customer_invoices", {
  id:            text("id").primaryKey(),
  orderId:       text("order_id").notNull().references(() => salesOrders.id),
  invoiceNumber: text("invoice_number").notNull().unique(),
  currency:      text("currency").notNull(),
  status:        text("status").notNull().default("issued"),
  totalMinor:    integer("total_minor").notNull(),
  issuedAt:      text("issued_at").notNull(),
  dueAt:         text("due_at"),
}, (t) => ({
  orderIdx:    index("customer_invoices_order_idx").on(t.orderId),
  statusValid: check("customer_invoices_status_valid", sql`${t.status} in ('issued','paid','void')`),
  totalValid:  check("customer_invoices_total_nonneg", sql`${t.totalMinor} >= 0`),
}));

export const customerInvoiceLines = sqliteTable("customer_invoice_lines", {
  id:             text("id").primaryKey(),
  invoiceId:      text("invoice_id").notNull().references(() => customerInvoices.id),
  orderLineId:    text("order_line_id").notNull().references(() => salesOrderLines.id),
  quantity:       real("quantity").notNull(),
  unitPriceMinor: integer("unit_price_minor").notNull(),
  lineTotalMinor: integer("line_total_minor").notNull(),
  position:       integer("position").notNull().default(0),   // order of the line on the invoice
}, (t) => ({
  invoiceIdx:  index("customer_invoice_lines_invoice_idx").on(t.invoiceId),
  uniquePos:   unique("customer_invoice_lines_invoice_position_uq").on(t.invoiceId, t.position),
  uniqueLine:  unique("customer_invoice_lines_invoice_order_line_uq").on(t.invoiceId, t.orderLineId),
  qtyPos:      check("customer_invoice_lines_qty_positive", sql`${t.quantity} > 0`),
  amountValid: check("customer_invoice_lines_amount_nonneg", sql`${t.unitPriceMinor} >= 0 and ${t.lineTotalMinor} >= 0`),
}));

/** Stock held for a confirmed order line. `reserved` is what is still held; dispatch lowers it.
 *  Available stock = qty_on_hand - sum(reserved). One row per order line; service lines have none. */
export const stockReservations = sqliteTable("stock_reservations", {
  id:          text("id").primaryKey(),
  orderId:     text("order_id").notNull().references(() => salesOrders.id),
  orderLineId: text("order_line_id").notNull().unique().references(() => salesOrderLines.id),
  inventoryId: text("inventory_id").notNull().references(() => inventory.id),
  quantity:    real("quantity").notNull(),   // originally reserved
  reserved:    real("reserved").notNull(),   // still held
  createdAt:   text("created_at").notNull(),
  updatedAt:   text("updated_at").notNull(),
}, (t) => ({
  inventoryIdx: index("stock_reservations_inventory_idx").on(t.inventoryId),
  orderIdx:     index("stock_reservations_order_idx").on(t.orderId),
  qtyPos:       check("stock_reservations_quantity_positive", sql`${t.quantity} > 0`),
  held:         check("stock_reservations_reserved_in_range", sql`${t.reserved} >= 0 and ${t.reserved} <= ${t.quantity}`),
}));

/** One row per payment accepted against a customer invoice (exact, short or over). A duplicate is never stored.
 *  `appliedMinor` is the part that reduced the invoice balance; `creditMinor` is any over-payment kept as credit. */
export const customerPayments = sqliteTable("customer_payments", {
  id:           text("id").primaryKey(),
  invoiceId:    text("invoice_id").notNull().references(() => customerInvoices.id),
  reference:    text("reference").notNull(),
  currency:     text("currency").notNull(),
  amountMinor:  integer("amount_minor").notNull(),
  appliedMinor: integer("applied_minor").notNull(),
  creditMinor:  integer("credit_minor").notNull().default(0),
  outcome:      text("outcome").notNull(),
  receivedAt:   text("received_at").notNull(),
}, (t) => ({
  invoiceIdx:   index("customer_payments_invoice_idx").on(t.invoiceId),
  outcomeValid: check("customer_payments_outcome_valid", sql`${t.outcome} in ('exact','short','over')`),
  amountValid:  check("customer_payments_amount_valid", sql`${t.amountMinor} > 0 and ${t.appliedMinor} >= 0 and ${t.creditMinor} >= 0`),
}));
/** Stored O2C exception: one open row per order and state (partial unique index). Resolved rows are kept. */
export const orderExceptions = sqliteTable("order_exceptions", {
  id:          text("id").primaryKey(),
  orderId:     text("order_id").notNull().references(() => salesOrders.id),
  state:       text("state").notNull(),                  // stock_short | shipment_failed | invoice_mismatch | payment_unmatched
  step:        text("step").notNull(),
  code:        text("code").notNull(),
  message:     text("message").notNull(),
  status:      text("status").notNull().default("open"), // open | resolved
  occurrences: integer("occurrences").notNull().default(1),
  openedAt:    text("opened_at").notNull(),
  lastSeenAt:  text("last_seen_at").notNull(),
  resolvedAt:  text("resolved_at"),
  resolvedBy:  text("resolved_by"),
}, (t) => ({
  orderIdx:  index("order_exceptions_order_idx").on(t.orderId),
  openUnique: uniqueIndex("order_exceptions_open_unique").on(t.orderId, t.state).where(sql`${t.status} = 'open'`),
  stateValid: check("order_exceptions_state_valid", sql`${t.state} in ('stock_short','shipment_failed','invoice_mismatch','payment_unmatched')`),
  statusValid: check("order_exceptions_status_valid", sql`${t.status} in ('open','resolved')`),
}));
/** A short order line waiting for stock. open -> ready (stock arrived) -> fulfilled (order confirmed). One per order line. */
export const backorders = sqliteTable("backorders", {
  id:          text("id").primaryKey(),
  orderId:     text("order_id").notNull().references(() => salesOrders.id),
  orderLineId: text("order_line_id").notNull().unique().references(() => salesOrderLines.id),
  hubId:       text("hub_id").notNull(),
  sku:         text("sku").notNull(),
  inventoryId: text("inventory_id").notNull().references(() => inventory.id),
  quantity:    real("quantity").notNull(),
  status:      text("status").notNull().default("open"), // open | ready | fulfilled
  createdAt:   text("created_at").notNull(),
  readyAt:     text("ready_at"),
  readyByGrnId: text("ready_by_grn_id"),
  fulfilledAt: text("fulfilled_at"),
}, (t) => ({
  orderIdx:    index("backorders_order_idx").on(t.orderId),
  statusIdx:   index("backorders_status_idx").on(t.status),
  qtyPos:      check("backorders_quantity_positive", sql`${t.quantity} > 0`),
  statusValid: check("backorders_status_valid", sql`${t.status} in ('open','ready','fulfilled')`),
}));
/** Audit log of manual invoice changes. APPEND-ONLY: triggers (migration 0010) abort UPDATE and DELETE. */
export const invoiceAmendments = sqliteTable("invoice_amendments", {
  id:            text("id").primaryKey(),
  invoiceId:     text("invoice_id").notNull().references(() => customerInvoices.id),
  invoiceLineId: text("invoice_line_id").notNull().references(() => customerInvoiceLines.id),
  field:         text("field").notNull(),                 // price | quantity
  oldValue:      real("old_value").notNull(),
  newValue:      real("new_value").notNull(),
  reason:        text("reason").notNull(),
  amendedBy:     text("amended_by").notNull(),
  amendedAt:     text("amended_at").notNull(),
}, (t) => ({
  invoiceIdx:  index("invoice_amendments_invoice_idx").on(t.invoiceId),
  fieldValid:  check("invoice_amendments_field_valid", sql`${t.field} in ('price','quantity')`),
  reasonValid: check("invoice_amendments_reason_present", sql`length(trim(${t.reason})) > 0`),
  changed:     check("invoice_amendments_value_changed", sql`${t.oldValue} <> ${t.newValue}`),
}));
// ── BILL OF MATERIALS (BOM) ──────────────────────────────────────────────────
// Adjacency list: one row per node, parent_node_id points at the parent
// (NULL for the single root). `position` keeps child order.

export const bomDocuments = sqliteTable("bom_documents", {
  bomId:     text("bom_id").primaryKey(),
  hubId:     text("hub_id").notNull(),
  name:      text("name").notNull(),
  variant:   text("variant").notNull(),               // Standard | Recipe | JobCard
  version:   integer("version").notNull(),
  createdAt: text("created_at").notNull(),
}, (t) => ({
  uniqueVersion: unique("bom_documents_hub_name_version_uq").on(t.hubId, t.name, t.version),
  variantValid:  check("bom_documents_variant_valid", sql`${t.variant} in ('Standard','Recipe','JobCard')`),
  versionPos:    check("bom_documents_version_positive", sql`${t.version} > 0`),
}));

export const bomNodes = sqliteTable("bom_nodes", {
  nodeId:        text("node_id").primaryKey(),
  bomId:         text("bom_id").notNull().references(() => bomDocuments.bomId),
  parentNodeId:  text("parent_node_id").references((): AnySQLiteColumn => bomNodes.nodeId),
  position:      integer("position").notNull(),       // order among siblings, from 0
  depth:         integer("depth").notNull(),          // root = 1; max 10
  componentId:   text("component_id").notNull(),
  quantity:      real("quantity").notNull(),
  unit:          text("unit").notNull(),
  unitCost:      real("unit_cost"),
  portionCount:  real("portion_count"),
  labourMinutes: real("labour_minutes"),
}, (t) => ({
  bomIdx:        index("bom_nodes_bom_idx").on(t.bomId),
  parentIdx:     index("bom_nodes_parent_idx").on(t.parentNodeId),
  oneRoot:       uniqueIndex("bom_nodes_one_root_uq").on(t.bomId).where(sql`${t.parentNodeId} is null`),
  uniquePos:     unique("bom_nodes_sibling_position_uq").on(t.bomId, t.parentNodeId, t.position),
  depthValid:    check("bom_nodes_depth_valid", sql`${t.depth} between 1 and 10`),
  qtyPositive:   check("bom_nodes_quantity_positive", sql`${t.quantity} > 0`),
  costValid:     check("bom_nodes_unit_cost_valid", sql`${t.unitCost} is null or ${t.unitCost} >= 0`),
  portionValid:  check("bom_nodes_portion_valid", sql`${t.portionCount} is null or ${t.portionCount} > 0`),
  labourValid:   check("bom_nodes_labour_valid", sql`${t.labourMinutes} is null or ${t.labourMinutes} >= 0`),
}));

export const substitutionRules = sqliteTable("substitution_rules", {
  id:                    text("id").primaryKey(),
  nodeId:                text("node_id").notNull().references(() => bomNodes.nodeId),
  substituteComponentId: text("substitute_component_id").notNull(),
  priority:              integer("priority").notNull(),   // 0 = highest
  condition:             text("condition"),
}, (t) => ({
  nodeIdx:       index("substitution_rules_node_idx").on(t.nodeId),
  uniquePriority: unique("substitution_rules_node_priority_uq").on(t.nodeId, t.priority),
  priorityValid: check("substitution_rules_priority_valid", sql`${t.priority} >= 0`),
}));
/** Production lots. Quantity is the produced/received lot size; stock movements
 *  against a lot are recorded in inventory_transactions (never edited here). */
export const lots = sqliteTable("lots", {
  lotId:       text("lot_id").primaryKey(),
  hubId:       text("hub_id").notNull(),
  inventoryId: text("inventory_id").notNull().references(() => inventory.id),
  quantity:    real("quantity").notNull(),
  unit:        text("unit").notNull(),
  producedAt:  text("produced_at").notNull(),
  expiresAt:   text("expires_at"),
  metadata:    text("metadata"),                       // JSON object of string values
  createdAt:   text("created_at").notNull(),
}, (t) => ({
  inventoryIdx: index("lots_inventory_idx").on(t.inventoryId),
  qtyPositive:  check("lots_quantity_positive", sql`${t.quantity} > 0`),
}));

/** Production plans. bomId has no FK until the BOM tables land (ERP-020). */
export const productionPlans = sqliteTable("production_plans", {
  planId:      text("plan_id").primaryKey(),
  hubId:       text("hub_id").notNull(),
  bomId:       text("bom_id").notNull(),
  targetQty:   real("target_qty").notNull(),
  unit:        text("unit").notNull(),
  scheduledAt: text("scheduled_at").notNull(),
  status:      text("status").notNull().default("draft"),
  createdAt:   text("created_at").notNull(),
  updatedAt:   text("updated_at").notNull(),
}, (t) => ({
  statusIdx:    index("production_plans_status_idx").on(t.status),
  qtyPositive:  check("production_plans_qty_positive", sql`${t.targetQty} > 0`),
  statusValid:  check("production_plans_status_valid", sql`${t.status} in ('draft','active','completed','cancelled')`),
}));


// ─────────────────────────────────────────────────────────────────────────────
// SUPPLY CHAIN TRACKING
// ─────────────────────────────────────────────────────────────────────────────

/** Cross-Hub chain-of-custody log. APPEND-ONLY: database triggers (migration
 *  0006) abort every UPDATE and DELETE. Events are numbered per shipment from 1
 *  with no gaps; an event that arrives early waits in pending_custody_events. */
export const shipmentEvents = sqliteTable("shipment_events", {
  id:             text("id").primaryKey(),
  shipmentId:     text("shipment_id").notNull(),
  sequenceNumber: integer("sequence_number").notNull(),
  transactionId:  text("transaction_id").notNull().unique(), // the B2B transaction that carried it
  fromHub:        text("from_hub").notNull(),
  toHub:          text("to_hub").notNull(),
  eventKind:      text("event_kind").notNull(),               // dispatched | in_transit | received | exception
  location:       text("location"),
  signedBy:       text("signed_by").notNull(),                // actor key reference
  signature:      text("signature").notNull(),                // reporter's detached signature over the event (see custodyEventSigningInput)
  occurredAt:     text("occurred_at").notNull(),
  createdAt:      text("created_at").notNull(),               // when this Hub stored it
}, (t) => ({
  uniqueSeq:   unique("shipment_events_shipment_seq_uq").on(t.shipmentId, t.sequenceNumber),
  shipmentIdx: index("shipment_events_shipment_idx").on(t.shipmentId),
  seqValid:    check("shipment_events_seq_positive", sql`${t.sequenceNumber} >= 1`),
  sigValid:    check("shipment_events_signature_present", sql`length(${t.signature}) > 0`),
  kindValid:   check("shipment_events_kind_valid", sql`${t.eventKind} in ('dispatched','in_transit','received','exception')`),
  firstIsDispatch: check("shipment_events_first_is_dispatch", sql`(${t.sequenceNumber} = 1) = (${t.eventKind} = 'dispatched')`),
}));

/** Custody events received ahead of a gap. Moved into shipment_events (and deleted
 *  from here) once every earlier sequence number has arrived. */
export const pendingCustodyEvents = sqliteTable("pending_custody_events", {
  id:             text("id").primaryKey(),
  shipmentId:     text("shipment_id").notNull(),
  sequenceNumber: integer("sequence_number").notNull(),
  transactionId:  text("transaction_id").notNull().unique(),
  fromHub:        text("from_hub").notNull(),
  toHub:          text("to_hub").notNull(),
  eventKind:      text("event_kind").notNull(),
  location:       text("location"),
  signedBy:       text("signed_by").notNull(),
  signature:      text("signature").notNull(),
  occurredAt:     text("occurred_at").notNull(),
  queuedAt:       text("queued_at").notNull(),
}, (t) => ({
  uniqueSeq:   unique("pending_custody_shipment_seq_uq").on(t.shipmentId, t.sequenceNumber),
  shipmentIdx: index("pending_custody_shipment_idx").on(t.shipmentId),
  seqValid:    check("pending_custody_seq_positive", sql`${t.sequenceNumber} >= 1`),
  sigValid:    check("pending_custody_signature_present", sql`length(${t.signature}) > 0`),
  kindValid:   check("pending_custody_kind_valid", sql`${t.eventKind} in ('dispatched','in_transit','received','exception')`),
}));

// ── MENU (Eatery) and GUEST ORDERS (EatOut) ──────────────────────────────────
// A menu item holds only what a guest may see: no cost, supplier or lot. Price is in minor units.
// A guest order is a draft sales order (customer_ref = its reference) plus the guest's contact,
// which stays here and is shown only to the Hub's own users.

export const menuItems = sqliteTable("menu_items", {
  id:          text("id").primaryKey(),
  hubId:       text("hub_id").notNull(),
  name:        text("name").notNull(),
  description: text("description").notNull().default(""),
  category:    text("category"),
  priceMinor:  integer("price_minor").notNull(),
  currency:    text("currency").notNull().default("ZAR"),
  available:   integer("available", { mode: "boolean" }).notNull().default(true),
  position:    integer("position").notNull().default(0),
  createdAt:   text("created_at").notNull(),
  updatedAt:   text("updated_at").notNull(),
}, (t) => ({
  hubIdx:     index("menu_items_hub_idx").on(t.hubId, t.position),
  nameValid:  check("menu_items_name_valid", sql`length(trim(${t.name})) between 1 and 100`),
  descValid:  check("menu_items_description_valid", sql`length(${t.description}) <= 500`),
  priceValid: check("menu_items_price_nonneg", sql`${t.priceMinor} >= 0`),
}));

/** How an Eatery takes reservations. No row: it takes none. Times are the Hub's local wall time. */
export const reservationSettings = sqliteTable("reservation_settings", {
  hubId:            text("hub_id").primaryKey(),
  /** IANA zone the opening hours are in, e.g. Africa/Johannesburg. */
  timeZone:         text("time_zone").notNull(),
  slotMinutes:      integer("slot_minutes").notNull(),
  seatsPerSlot:     integer("seats_per_slot").notNull(),
  maxParty:         integer("max_party").notNull(),
  daysAhead:        integer("days_ahead").notNull(),
  minNoticeMinutes: integer("min_notice_minutes").notNull(),
  updatedAt:        text("updated_at").notNull(),
}, (t) => ({
  slotValid:   check("reservation_settings_slot_valid", sql`${t.slotMinutes} between 15 and 240`),
  seatsValid:  check("reservation_settings_seats_valid", sql`${t.seatsPerSlot} between 1 and 500`),
  partyValid:  check("reservation_settings_party_valid", sql`${t.maxParty} between 1 and ${t.seatsPerSlot}`),
  aheadValid:  check("reservation_settings_ahead_valid", sql`${t.daysAhead} between 0 and 365`),
  noticeValid: check("reservation_settings_notice_valid", sql`${t.minNoticeMinutes} between 0 and 10080`),
}));

/** Opening hours for reservations, one range per weekday (0 = Sunday). No row: closed that day. */
export const reservationHours = sqliteTable("reservation_hours", {
  hubId:   text("hub_id").notNull().references(() => reservationSettings.hubId, { onDelete: "cascade" }),
  weekday: integer("weekday").notNull(),
  opens:   text("opens").notNull(),   // HH:MM
  closes:  text("closes").notNull(),  // HH:MM, after opens
}, (t) => ({
  pk:           primaryKey({ columns: [t.hubId, t.weekday] }),
  weekdayValid: check("reservation_hours_weekday_valid", sql`${t.weekday} between 0 and 6`),
  orderValid:   check("reservation_hours_order_valid", sql`${t.opens} < ${t.closes}`),
}));

/** A guest's reservation request. The guest's name and phone are for the Hub's own users only. */
export const reservations = sqliteTable("reservations", {
  id:              text("id").primaryKey(),
  hubId:           text("hub_id").notNull(),
  reference:       text("reference").notNull().unique(),   // e.g. RS-7K2Q9M, shown to the guest
  date:            text("date").notNull(),                 // YYYY-MM-DD, Hub local
  time:            text("time").notNull(),                 // HH:MM, Hub local: the slot's start
  partySize:       integer("party_size").notNull(),
  guestName:       text("guest_name").notNull(),
  guestPhone:      text("guest_phone").notNull(),
  note:            text("note"),
  status:          text("status").notNull().default("waiting"), // waiting | accepted | declined
  /** SHA-256 (hex) of the guest's status token; the token itself is only in the guest's link. */
  statusTokenHash: text("status_token_hash").notNull().unique(),
  declineReason:   text("decline_reason"),
  createdAt:       text("created_at").notNull(),
  decidedAt:       text("decided_at"),
}, (t) => ({
  slotIdx:     index("reservations_slot_idx").on(t.hubId, t.date, t.time),
  statusValid: check("reservations_status_valid", sql`${t.status} in ('waiting','accepted','declined')`),
  partyValid:  check("reservations_party_valid", sql`${t.partySize} between 1 and 500`),
  nameValid:   check("reservations_name_valid", sql`length(trim(${t.guestName})) between 1 and 80`),
  phoneValid:  check("reservations_phone_valid", sql`length(${t.guestPhone}) between 6 and 20`),
  reasonValid: check("reservations_reason_valid", sql`${t.declineReason} is null or length(${t.declineReason}) <= 200`),
  decidedValid: check("reservations_decided_valid", sql`(${t.status} = 'waiting') = (${t.decidedAt} is null)`),
}));

export const guestOrders = sqliteTable("guest_orders", {
  reference:   text("reference").primaryKey(),                 // e.g. EO-7K2Q9M, shown to the guest
  orderId:     text("order_id").notNull().unique().references(() => salesOrders.id),
  guestName:   text("guest_name").notNull(),
  guestPhone:  text("guest_phone").notNull(),
  note:        text("note"),
  createdAt:   text("created_at").notNull(),
  /** SHA-256 (hex) of the guest's status token; the token itself is only in the guest's link. */
  statusTokenHash: text("status_token_hash").unique(),
  /** When the restaurant accepted or declined, and why it declined (shown to the guest). */
  decidedAt:     text("decided_at"),
  declineReason: text("decline_reason"),
}, (t) => ({
  nameValid:  check("guest_orders_name_valid", sql`length(trim(${t.guestName})) between 1 and 80`),
  phoneValid: check("guest_orders_phone_valid", sql`length(${t.guestPhone}) between 6 and 20`),
  reasonValid: check("guest_orders_reason_valid", sql`${t.declineReason} is null or length(${t.declineReason}) <= 200`),
}));
