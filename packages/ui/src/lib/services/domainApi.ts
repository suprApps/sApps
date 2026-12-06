// Domain API (UI side): read the Hub's ERP data through its local API (hub-node uiServer.ts).
//
// The UI never reads erp.db. `connectHub` plugs in a DomainPort (an authenticated GET to this same
// origin); every answer is checked here with a strict schema, so a component only ever gets typed data.
// Without a port, every call returns `{ ok: false, reason: "not-connected" }`.
import { z } from "zod";

/** `post` sends a command with no body (e.g. resolve a match exception); `send` one with a JSON body. */
export type DomainPort = {
  get(path: string): Promise<unknown>;
  post?(path: string): Promise<unknown>;
  send?(method: "POST" | "PATCH" | "PUT", path: string, body: unknown): Promise<unknown>;
};

let port: DomainPort | null = null;
export function setDomainPort(p: DomainPort | null): void {
  port = p;
}

/** Thrown by a port for a non-2xx answer. */
export class DomainHttpError extends Error {
  constructor(readonly status: number) {
    super(`DomainHttpError: ${status}`);
    this.name = "DomainHttpError";
  }
}

/** `rejected`: the Hub refused a command (409: read-only Hub, or already done). */
export type Result<T> = { ok: true; data: T } | { ok: false; reason: "not-connected" | "not-found" | "not-enabled" | "rejected" | "failed" };

async function checked<T>(call: (p: DomainPort) => Promise<unknown> | null, schema: z.ZodType<T>): Promise<Result<T>> {
  const pending = port ? call(port) : null;
  if (!pending) return { ok: false, reason: "not-connected" };
  try {
    const parsed = schema.safeParse(await pending);
    return parsed.success ? { ok: true, data: parsed.data } : { ok: false, reason: "failed" };
  } catch (error) {
    if (error instanceof DomainHttpError && error.status === 404) return { ok: false, reason: "not-found" };
    if (error instanceof DomainHttpError && error.status === 403) return { ok: false, reason: "not-enabled" };
    if (error instanceof DomainHttpError && error.status === 409) return { ok: false, reason: "rejected" };
    return { ok: false, reason: "failed" };
  }
}
const getChecked = <T>(path: string, schema: z.ZodType<T>) => checked((p) => p.get(path), schema);
const sendChecked = <T>(method: "POST" | "PATCH" | "PUT", path: string, body: unknown, schema: z.ZodType<T>) =>
  checked((p) => p.send?.(method, path, body) ?? null, schema);
const postChecked = <T>(path: string, schema: z.ZodType<T>) => checked((p) => p.post?.(path) ?? null, schema);

// ── P2I ──────────────────────────────────────────────────────────────────────

export const PLAN_STATUSES = ["draft", "active", "completed", "cancelled"] as const;
export const INVENTORY_REASONS = ["production", "purchase", "sale", "adjustment", "wastage"] as const;

export const PlanSummarySchema = z.strictObject({
  planId: z.string(),
  bomId: z.string(),
  bomName: z.string().nullable(),
  targetQty: z.number(),
  unit: z.string(),
  scheduledAt: z.string(),
  status: z.enum(PLAN_STATUSES),
  updatedAt: z.string(),
});
export type PlanSummary = z.infer<typeof PlanSummarySchema>;

export const PlanDetailSchema = PlanSummarySchema.extend({ createdAt: z.string(), bomVariant: z.string().nullable() });
export type PlanDetail = z.infer<typeof PlanDetailSchema>;

export const InventoryLogEntrySchema = z.strictObject({
  id: z.string(),
  sku: z.string(),
  description: z.string(),
  kind: z.enum(["receipt", "issue", "adjustment", "transfer"]),
  reason: z.enum(INVENTORY_REASONS),
  qty: z.number(),
  unit: z.string(),
  lotId: z.string().nullable(),
  sourceRef: z.string().nullable(),
  createdAt: z.string(),
});
export type InventoryLogEntry = z.infer<typeof InventoryLogEntrySchema>;

export const InventoryLogSchema = z.strictObject({
  entries: z.array(InventoryLogEntrySchema),
  lotTracking: z.boolean(),
  pendingChanges: z.number().int().nonnegative(),
});
export type InventoryLog = z.infer<typeof InventoryLogSchema>;

export const LotViewSchema = z.strictObject({
  lotId: z.string(),
  sku: z.string(),
  description: z.string(),
  quantity: z.number(),
  unit: z.string(),
  producedAt: z.string(),
  expiresAt: z.string().nullable(),
});
export type LotView = z.infer<typeof LotViewSchema>;

export type InventoryQuery = { sku?: string; lotId?: string; reason?: (typeof INVENTORY_REASONS)[number]; from?: string; to?: string };

const query = (params: Record<string, string | undefined>) => {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v) q.set(k, v);
  const s = q.toString();
  return s ? `?${s}` : "";
};
const seg = (id: string) => encodeURIComponent(id);

export const listProductionPlans = (status?: PlanSummary["status"]) =>
  getChecked(`/api/p2i/plans${query({ status })}`, z.strictObject({ plans: z.array(PlanSummarySchema) })).then(map((d) => d.plans));
export const getProductionPlan = (planId: string) =>
  getChecked(`/api/p2i/plans/${seg(planId)}`, z.strictObject({ plan: PlanDetailSchema })).then(map((d) => d.plan));
export const getInventoryLog = (q: InventoryQuery = {}) => getChecked(`/api/p2i/inventory${query(q)}`, InventoryLogSchema);
export const getLot = (lotId: string) =>
  getChecked(`/api/p2i/lots/${seg(lotId)}`, z.strictObject({ lot: LotViewSchema })).then(map((d) => d.lot));

function map<A, B>(f: (a: A) => B): (r: Result<A>) => Result<B> {
  return (r) => (r.ok ? { ok: true, data: f(r.data) } : r);
}

// TASK-UI-020: what a plan run takes and makes, and the two commands that run it.
const RequirementProblemSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("no-output-item"), sku: z.string().max(200) }),
  z.strictObject({ kind: z.literal("not-stocked"), sku: z.string().max(200) }),
  z.strictObject({ kind: z.literal("short"), sku: z.string().max(200), required: z.number(), available: z.number() }),
]);
export type RequirementProblem = z.infer<typeof RequirementProblemSchema>;

export const PlanRequirementsSchema = z.strictObject({
  planId: z.string(),
  status: z.enum(PLAN_STATUSES),
  output: z.strictObject({ sku: z.string(), description: z.string().nullable(), quantity: z.number(), unit: z.string(), lotTracked: z.boolean() }),
  components: z.array(z.strictObject({
    sku: z.string(), description: z.string().nullable(), required: z.number(), available: z.number(), unit: z.string().nullable(),
  })).max(1000),
  ready: z.boolean(),
  problems: z.array(RequirementProblemSchema).max(1000),
});
export type PlanRequirements = z.infer<typeof PlanRequirementsSchema>;

export const getPlanRequirements = (planId: string) =>
  getChecked(`/api/p2i/plans/${seg(planId)}/requirements`, z.strictObject({ requirements: PlanRequirementsSchema })).then(map((d) => d.requirements));
/** draft -> active. `rejected`: the plan is not a draft, or the Hub is read-only. */
export const startPlan = (planId: string) =>
  postChecked(`/api/p2i/plans/${seg(planId)}/start`, z.strictObject({ planId: z.string(), status: z.literal("active") }));
/** active -> completed: stock moves. `rejected`: not ready, not active, or the Hub is read-only. */
export const executePlan = (planId: string) =>
  postChecked(`/api/p2i/plans/${seg(planId)}/execute`, z.strictObject({ planId: z.string(), status: z.literal("completed"), lotId: z.string().nullable() }));

// ── BOM ──────────────────────────────────────────────────────────────────────

export const BOM_VARIANTS = ["Standard", "Recipe", "JobCard"] as const;

export const BomSummarySchema = z.strictObject({
  bomId: z.string(),
  name: z.string(),
  variant: z.enum(BOM_VARIANTS),
  version: z.number().int(),
  createdAt: z.string(),
  nodeCount: z.number().int(),
});
export type BomSummary = z.infer<typeof BomSummarySchema>;

export type BomTreeNode = {
  nodeId: string;
  componentId: string;
  quantity: number;
  unit: string;
  cost: number;
  unpriced: boolean;
  substituted: boolean;
  portionCount?: number | undefined;
  labourMinutes?: number | undefined;
  children: BomTreeNode[];
};

/** Bounded depth (a stored BOM has at most 10 levels), so a hostile reply cannot recurse forever. */
const nodeAt = (depth: number): z.ZodType<BomTreeNode> =>
  z.strictObject({
    nodeId: z.string(),
    componentId: z.string(),
    quantity: z.number(),
    unit: z.string(),
    cost: z.number(),
    unpriced: z.boolean(),
    substituted: z.boolean(),
    portionCount: z.number().optional(),
    labourMinutes: z.number().optional(),
    children: depth >= 10 ? z.array(z.never()).max(0) : z.array(z.lazy(() => nodeAt(depth + 1))),
  });

export const BomViewSchema = z.strictObject({
  bomId: z.string(),
  name: z.string(),
  variant: z.enum(BOM_VARIANTS),
  version: z.number().int(),
  createdAt: z.string(),
  totalCost: z.number(),
  portionCost: z.number().nullable(),
  labourMinutes: z.number().nullable(),
  unpricedComponents: z.array(z.string()),
  tree: nodeAt(1),
});
export type BomView = z.infer<typeof BomViewSchema>;

export const listBoms = () => getChecked("/api/bom", z.strictObject({ boms: z.array(BomSummarySchema) })).then(map((d) => d.boms));
export const getBom = (bomId: string) => getChecked(`/api/bom/${seg(bomId)}`, z.strictObject({ bom: BomViewSchema })).then(map((d) => d.bom));

// ── Procure-to-Pay ───────────────────────────────────────────────────────────

export const PO_STATUSES = ["draft", "pending", "acknowledged", "received", "invoiced", "paid", "cancelled"] as const;
export type PoStatus = (typeof PO_STATUSES)[number];

const uuid = z.string().uuid();

export const PoSummarySchema = z.strictObject({
  poId: uuid,
  supplierDid: z.string().startsWith("did:").max(200),
  supplierName: z.string().max(100).nullable(),
  status: z.enum(PO_STATUSES),
  currency: z.string().regex(/^[A-Z]{3}$/),
  totalMinor: z.number().int(),
  lineCount: z.number().int(),
  openExceptions: z.number().int().nonnegative(),
  disputedExceptions: z.number().int().nonnegative(),
  sync: z.enum(["synced", "pending", "conflict"]).nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type PoSummary = z.infer<typeof PoSummarySchema>;

export const PoLineSchema = z.strictObject({
  lineId: uuid,
  sku: z.string(),
  description: z.string(),
  quantity: z.number(),
  unitPriceMinor: z.number().int(),
  lineTotalMinor: z.number().int(),
  received: z.number(),
  invoiced: z.number().nullable(),
  match: z.enum(["not-invoiced", "matched", "exception", "disputed", "resolved"]),
});
export type PoLine = z.infer<typeof PoLineSchema>;

export const MatchExceptionViewSchema = z.strictObject({
  exceptionId: uuid,
  lineId: uuid,
  sku: z.string(),
  invoiceNumber: z.string(),
  field: z.enum(["quantity", "price"]),
  poValue: z.number(),
  grnValue: z.number(),
  invoiceValue: z.number(),
  status: z.enum(["open", "resolved", "disputed"]),
  createdAt: z.string(),
  resolvedAt: z.string().nullable(),
});
export type MatchExceptionView = z.infer<typeof MatchExceptionViewSchema>;

export const PoDetailSchema = PoSummarySchema.extend({
  lines: z.array(PoLineSchema).max(500),
  grns: z.array(z.strictObject({
    grnId: uuid,
    receivedAt: z.string(),
    notes: z.string().nullable(),
    lines: z.array(z.strictObject({ lineId: uuid, sku: z.string(), received: z.number() })).max(500),
  })).max(500),
  invoices: z.array(z.strictObject({ invoiceId: uuid, invoiceNumber: z.string(), issuedAt: z.string(), totalMinor: z.number().int() })).max(500),
  exceptions: z.array(MatchExceptionViewSchema).max(1000),
});
export type PoDetail = z.infer<typeof PoDetailSchema>;

export const listPurchaseOrders = (status?: PoStatus) =>
  getChecked(`/api/p2p/orders${query({ status })}`, z.strictObject({ orders: z.array(PoSummarySchema) })).then(map((d) => d.orders));
export const getPurchaseOrder = (poId: string) =>
  getChecked(`/api/p2p/orders/${seg(poId)}`, z.strictObject({ order: PoDetailSchema })).then(map((d) => d.order));
const DecisionSchema = z.strictObject({ exceptionId: uuid, poId: uuid, poStatus: z.enum(PO_STATUSES) });
/** Accept the supplier's invoice (accept remote). `rejected`: the Hub is read-only, or it was already decided. */
export const resolveMatchException = (exceptionId: string) =>
  postChecked(`/api/p2p/exceptions/${seg(exceptionId)}/resolve`, DecisionSchema);
/** Keep this Hub's figures (accept local): the invoice is disputed and the PO stays unpaid. */
export const disputeMatchException = (exceptionId: string) =>
  postChecked(`/api/p2p/exceptions/${seg(exceptionId)}/dispute`, DecisionSchema);

// ── Order-to-Cash ────────────────────────────────────────────────────────────

export const SALES_ORDER_STATUSES = ["draft", "confirmed", "dispatched", "invoiced", "paid", "cancelled"] as const;
export type SalesOrderStatus = (typeof SALES_ORDER_STATUSES)[number];
const INVOICE_STATUSES = ["issued", "paid", "void"] as const;

export const SalesOrderSummarySchema = z.strictObject({
  orderId: uuid,
  customerRef: z.string().max(200),
  customerDid: z.string().startsWith("did:").max(200).nullable(),
  variant: z.enum(["Standard", "Lease"]),
  status: z.enum(SALES_ORDER_STATUSES),
  currency: z.string().regex(/^[A-Z]{3}$/),
  totalMinor: z.number().int(),
  lineCount: z.number().int(),
  lease: z.strictObject({ leaseStartDate: z.string(), leaseEndDate: z.string(), monthlyRentZAR: z.number().int() }).nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type SalesOrderSummary = z.infer<typeof SalesOrderSummarySchema>;

const InvoiceSummarySchema = z.strictObject({
  invoiceId: uuid,
  invoiceNumber: z.string(),
  status: z.enum(INVOICE_STATUSES),
  totalMinor: z.number().int(),
  issuedAt: z.string(),
  dueAt: z.string().nullable(),
  amendmentCount: z.number().int().nonnegative(),
});

export const SalesOrderDetailSchema = SalesOrderSummarySchema.extend({
  lines: z.array(z.strictObject({
    lineId: uuid, sku: z.string(), description: z.string(), quantity: z.number(),
    unitPriceMinor: z.number().int(), lineTotalMinor: z.number().int(), dispatched: z.number(),
  })).max(500),
  dispatches: z.array(z.strictObject({
    dispatchId: uuid, dispatchedAt: z.string(), shipmentId: uuid.nullable(),
    lines: z.array(z.strictObject({ lineId: uuid, sku: z.string(), quantity: z.number() })).max(500),
  })).max(500),
  invoices: z.array(InvoiceSummarySchema).max(500),
  /** The guest behind an EatOut order; this Hub's own users only. */
  guest: z.strictObject({
    reference: z.string().max(20), guestName: z.string().max(80), guestPhone: z.string().max(20), note: z.string().max(200).nullable(),
    decision: z.enum(["waiting", "accepted", "declined"]), declineReason: z.string().max(200).nullable(),
  }).nullable().optional(),
});
export type SalesOrderDetail = z.infer<typeof SalesOrderDetailSchema>;

export const AmendmentSchema = z.strictObject({
  amendmentId: uuid,
  invoiceLineId: uuid,
  sku: z.string(),
  field: z.enum(["price", "quantity"]),
  oldValue: z.number(),
  newValue: z.number(),
  reason: z.string().max(500),
  amendedBy: z.string().max(200),
  amendedAt: z.string(),
});
export type Amendment = z.infer<typeof AmendmentSchema>;

export const CustomerInvoiceSchema = InvoiceSummarySchema.extend({
  orderId: uuid,
  orderVariant: z.enum(["Standard", "Lease"]),
  customerRef: z.string().max(200),
  currency: z.string().regex(/^[A-Z]{3}$/),
  lines: z.array(z.strictObject({
    invoiceLineId: uuid, sku: z.string(), description: z.string(), quantity: z.number(),
    unitPriceMinor: z.number().int(), lineTotalMinor: z.number().int(),
  })).max(500),
  amendments: z.array(AmendmentSchema).max(1000),
});
export type CustomerInvoice = z.infer<typeof CustomerInvoiceSchema>;

export const listSalesOrders = (status?: SalesOrderStatus) =>
  getChecked(`/api/o2c/orders${query({ status })}`, z.strictObject({ orders: z.array(SalesOrderSummarySchema) })).then(map((d) => d.orders));
export const getSalesOrder = (orderId: string) =>
  getChecked(`/api/o2c/orders/${seg(orderId)}`, z.strictObject({ order: SalesOrderDetailSchema })).then(map((d) => d.order));
/** An invoice line a buyer Hub disputed (this Hub is the supplier). */
export const InboundDisputeSchema = z.strictObject({
  disputeId: uuid,
  buyerDid: z.string().startsWith("did:").max(200),
  buyerName: z.string().max(100).nullable(),
  poId: uuid,
  currency: z.string().regex(/^[A-Z]{3}$/),
  invoiceNumber: z.string().max(100),
  sku: z.string().max(100),
  field: z.enum(["quantity", "price"]),
  poValue: z.number(),
  grnValue: z.number(),
  invoiceValue: z.number(),
  disputedAt: z.string(),
  receivedAt: z.string(),
});
export type InboundDispute = z.infer<typeof InboundDisputeSchema>;
export const listInboundDisputes = () =>
  getChecked("/api/o2c/disputes", z.strictObject({ disputes: z.array(InboundDisputeSchema).max(500) })).then(map((d) => d.disputes));

export const getCustomerInvoice = (invoiceId: string) =>
  getChecked(`/api/o2c/invoices/${seg(invoiceId)}`, z.strictObject({ invoice: CustomerInvoiceSchema })).then(map((d) => d.invoice));

// ── Supply chain ─────────────────────────────────────────────────────────────

export const SHIPMENT_EVENT_KINDS = ["dispatched", "in_transit", "received", "exception"] as const;

export const ShipmentSummarySchema = z.strictObject({
  shipmentId: uuid,
  eventCount: z.number().int().nonnegative(),
  pendingCount: z.number().int().nonnegative(),
  latestKind: z.enum(SHIPMENT_EVENT_KINDS).nullable(),
  latestAt: z.string().nullable(),
  dispatchedAt: z.string().nullable(),
  waitingFor: z.number().int().positive().nullable(),
  sync: z.enum(["synced", "pending"]),
});
export type ShipmentSummary = z.infer<typeof ShipmentSummarySchema>;

const HubRefSchema = z.strictObject({ did: z.string().startsWith("did:").max(200), name: z.string().max(200).nullable() });

export const TimelineStepSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("event"),
    sequenceNumber: z.number().int().positive(),
    eventKind: z.enum(SHIPMENT_EVENT_KINDS),
    reportedBy: HubRefSchema,
    goingTo: HubRefSchema,
    location: z.string().max(200).nullable(),
    occurredAt: z.string(),
    inChain: z.boolean(),
  }),
  z.strictObject({ kind: z.literal("gap"), from: z.number().int().positive(), to: z.number().int().positive() }),
]);
export type TimelineStep = z.infer<typeof TimelineStepSchema>;

export const CustodyTimelineSchema = z.strictObject({
  shipmentId: uuid,
  steps: z.array(TimelineStepSchema).max(5_000),
  eventCount: z.number().int().nonnegative(),
  pendingCount: z.number().int().nonnegative(),
  sync: z.enum(["synced", "pending"]),
});
export type CustodyTimeline = z.infer<typeof CustodyTimelineSchema>;

export const listShipments = () =>
  getChecked("/api/supply-chain/shipments", z.strictObject({ shipments: z.array(ShipmentSummarySchema) })).then(map((d) => d.shipments));
export const getCustodyTimeline = (shipmentId: string) =>
  getChecked(`/api/supply-chain/shipments/${seg(shipmentId)}`, z.strictObject({ timeline: CustodyTimelineSchema })).then(map((d) => d.timeline));

// ── Guest menu (Eatery, owner side) ──────────────────────────────────────────

export const MenuItemSchema = z.strictObject({
  itemId: uuid,
  name: z.string().max(100),
  description: z.string().max(500),
  category: z.string().max(50).nullable(),
  priceMinor: z.number().int().nonnegative(),
  currency: z.string().regex(/^[A-Z]{3}$/),
  available: z.boolean(),
  position: z.number().int(),
  updatedAt: z.string(),
});
export type MenuItem = z.infer<typeof MenuItemSchema>;
export type MenuItemDraft = { name: string; description?: string; category?: string | null; priceMinor: number; available?: boolean; position?: number };

export const listMenuItems = () => getChecked("/api/menu", z.strictObject({ items: z.array(MenuItemSchema).max(500) })).then(map((d) => d.items));
export const addMenuItem = (draft: MenuItemDraft) =>
  sendChecked("POST", "/api/menu", draft, z.strictObject({ item: MenuItemSchema })).then(map((d) => d.item));
export const updateMenuItem = (itemId: string, patch: Partial<MenuItemDraft>) =>
  sendChecked("PATCH", `/api/menu/${seg(itemId)}`, patch, z.strictObject({ item: MenuItemSchema })).then(map((d) => d.item));

// ── Guest order decisions (EatOut, owner side) ───────────────────────────────

const GuestDecisionSchema = z.strictObject({
  guest: z.strictObject({
    reference: z.string().max(20), guestName: z.string().max(80), guestPhone: z.string().max(20), note: z.string().max(200).nullable(),
    decision: z.enum(["waiting", "accepted", "declined"]), declineReason: z.string().max(200).nullable(),
  }),
});
/** Accept a guest order: the sales order is confirmed. `rejected`: already decided, or the Hub is read-only. */
export const acceptGuestOrder = (orderId: string) => postChecked(`/api/guest-orders/${seg(orderId)}/accept`, GuestDecisionSchema);
/** Decline a guest order; the reason (optional, max 200) is shown to the guest. */
export const declineGuestOrder = (orderId: string, reason: string) =>
  sendChecked("POST", `/api/guest-orders/${seg(orderId)}/decline`, reason ? { reason } : {}, GuestDecisionSchema);

// ── Reservations (Eatery, owner side) ────────────────────────────────────────

const hhmm = z.string().regex(/^\d{2}:\d{2}$/);
export const ReservationSettingsSchema = z.strictObject({
  timeZone: z.string().max(64),
  slotMinutes: z.number().int(),
  seatsPerSlot: z.number().int(),
  maxParty: z.number().int(),
  daysAhead: z.number().int(),
  minNoticeMinutes: z.number().int(),
  hours: z.array(z.strictObject({ weekday: z.number().int().min(0).max(6), opens: hhmm, closes: hhmm })).max(7),
});
export type ReservationSettings = z.infer<typeof ReservationSettingsSchema>;

export const ReservationViewSchema = z.strictObject({
  reservationId: uuid,
  reference: z.string().regex(/^RS-[2-9A-Z]{6}$/),
  date: z.string(),
  time: hhmm,
  partySize: z.number().int().positive(),
  guestName: z.string().max(80),
  guestPhone: z.string().max(20),
  note: z.string().max(200).nullable(),
  state: z.enum(["waiting", "accepted", "declined"]),
  declineReason: z.string().max(200).nullable(),
  createdAt: z.string(),
  decidedAt: z.string().nullable(),
});
export type ReservationView = z.infer<typeof ReservationViewSchema>;

export const getReservationSettings = () =>
  getChecked("/api/reservations/settings", z.strictObject({ settings: ReservationSettingsSchema.nullable() })).then(map((d) => d.settings));
/** Replace the settings. `failed`: the Hub refused them (it checks every field). */
export const saveReservationSettings = (settings: ReservationSettings) =>
  sendChecked("PUT", "/api/reservations/settings", settings, z.strictObject({ settings: ReservationSettingsSchema })).then(map((d) => d.settings));
export const listReservations = (date?: string) =>
  getChecked(`/api/reservations${query({ date })}`, z.strictObject({ reservations: z.array(ReservationViewSchema).max(500) })).then(map((d) => d.reservations));
const OneReservation = z.strictObject({ reservation: ReservationViewSchema });
/** `rejected`: already decided, or the Hub is read-only. */
export const acceptReservation = (id: string) => postChecked(`/api/reservations/${seg(id)}/accept`, OneReservation).then(map((d) => d.reservation));
export const declineReservation = (id: string, reason: string) =>
  sendChecked("POST", `/api/reservations/${seg(id)}/decline`, reason ? { reason } : {}, OneReservation).then(map((d) => d.reservation));
