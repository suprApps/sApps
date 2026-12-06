/**
 * The ready-made agent tool handlers: one per manifest tool, each calling the erp-domain API.
 *
 * startHub uses this set when `agent.domainApi` is not given. Every handler:
 *   - gets arguments already checked by the tool's zod schema (dispatcher);
 *   - calls only erp-domain functions (no SQL here);
 *   - returns a small summary, not the stored row; the gateway then strips private fields;
 *   - turns a domain-schema rejection into `ToolInputRejected` (paths and messages, no input values).
 *
 * Tool words map to domain words like this:
 *   productId -> sku (also used as the line description), unitPrice (rand) -> unitPriceMinor (cents).
 *
 * Tools with no domain function yet throw `ToolNotSupported`, which the agent gets as a DOMAIN_ERROR:
 * forecast_harvest, create_menu_item, create_job_card.
 */
import { randomUUID } from "node:crypto";
import type { Vertical } from "@sapps/shared-schemas";
import type { ErpDb } from "@sapps/erp-domain/db";
import {
  createPO, savePurchaseOrder, dispatchPurchaseOrder, createSalesOrder, saveSalesOrder,
  listInventoryLevels, loadBom, rollUpCost, createProductionPlan, saveProductionPlan, reservationAvailability,
  type B2BCommandBus,
} from "@sapps/erp-domain";
import type { DomainApi } from "@sapps/byo-agent";

export class ToolNotSupported extends Error {
  constructor(toolName: string) {
    super(`ToolNotSupported: ${toolName} has no domain function on this Hub yet`);
    this.name = "ToolNotSupported";
  }
}

export class ToolInputRejected extends Error {
  constructor(detail: string) {
    super(`ToolInputRejected: ${detail}`);
    this.name = "ToolInputRejected";
  }
}

export type ErpAgentDeps = {
  erpDb: ErpDb;
  /** The Hub's id used on ERP records. */
  hubId: string;
  /** This Hub's DID (sender of dispatched purchase orders). */
  did: string;
  vertical: Vertical;
  commandBus: B2BCommandBus;
  /** ISO currency for new orders. Default ZAR. */
  currency?: string;
  newId?: () => string;
  now?: () => Date;
};

const toMinor = (rand: number) => Math.round(rand * 100);

type ZodLikeError = Error & { issues: Array<{ path: PropertyKey[]; message: string }> };
/** By shape, not instanceof: erp-domain may load its own copy of zod. */
const isZodError = (e: unknown): e is ZodLikeError =>
  e instanceof Error && e.name === "ZodError" && Array.isArray((e as { issues?: unknown }).issues);

/** Domain schema errors become ToolInputRejected with paths and messages only. */
function guarded<P, R>(fn: (p: P) => R): (p: P) => R {
  return (p) => {
    try {
      return fn(p);
    } catch (error) {
      if (isZodError(error)) {
        const detail = error.issues.slice(0, 5).map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ");
        throw new ToolInputRejected(detail);
      }
      throw error;
    }
  };
}

const notSupported = (name: string) => () => {
  throw new ToolNotSupported(name);
};

export function createErpAgentDomainApi(deps: ErpAgentDeps): DomainApi {
  const { erpDb: db, hubId } = deps;
  const newId = deps.newId ?? randomUUID;
  const now = deps.now ?? (() => new Date());
  const currency = deps.currency ?? "ZAR";

  const lines = (ls: ReadonlyArray<{ productId: string; quantity: number; unitPrice: number }>) =>
    ls.map((l) => ({ id: newId(), sku: l.productId, description: l.productId, quantity: l.quantity, unitPriceMinor: toMinor(l.unitPrice) }));

  return {
    draft_purchase_order: guarded((p) => {
      const po = savePurchaseOrder(db, createPO({ id: newId(), hubId, supplierDid: p.supplierDID, currency, lines: lines(p.lines), now: now() }));
      return { poId: po.id, status: po.status, currency: po.currency, totalMinor: po.totalMinor, lines: po.lines.map((l) => ({ sku: l.sku, quantity: l.quantity })) };
    }),

    dispatch_purchase_order: guarded((p) => {
      const message = dispatchPurchaseOrder(db, p.poId, { bus: deps.commandBus, fromHubDid: deps.did, vertical: deps.vertical, now: now() });
      return { poId: p.poId, status: "pending", transactionId: message.transactionId };
    }),

    get_inventory_levels: guarded((p) => ({ items: listInventoryLevels(db, p.productIds) })),

    create_sales_order: guarded((p) => {
      const order = saveSalesOrder(db, createSalesOrder({
        id: newId(), hubId, customerRef: p.customerDID ?? "agent-draft", ...(p.customerDID ? { customerDid: p.customerDID } : {}),
        currency, lines: lines(p.lines), now: now(),
      }));
      return { orderId: order.id, status: order.status, currency: order.currency, totalMinor: order.totalMinor };
    }),

    roll_up_bom_cost: guarded((p) => {
      const r = rollUpCost(loadBom(db, p.bomId), new Map());
      return {
        bomId: r.bomId, variant: r.variant, totalCost: r.totalCost, unpricedComponents: r.unpricedComponents,
        components: r.nodes.map((n) => ({ componentId: n.componentId, depth: n.depth, quantity: n.quantity, cost: n.cost, unpriced: n.unpriced })),
        ...(r.portionCost !== undefined ? { portionCost: r.portionCost } : {}),
        ...(r.labourMinutes !== undefined ? { labourMinutes: r.labourMinutes } : {}),
      };
    }),

    create_production_plan: guarded((p) => {
      const bom = loadBom(db, p.bomId); // also proves the BOM exists
      const plan = saveProductionPlan(db, createProductionPlan({
        planId: newId(), hubId, bomId: p.bomId, targetQty: p.targetQty, unit: bom.root.unit, scheduledAt: p.scheduledAt,
      }), now());
      return { planId: plan.planId, status: plan.status, targetQty: plan.targetQty, unit: plan.unit, scheduledAt: plan.scheduledAt };
    }),

    generate_lease_draft: guarded((p) => {
      const order = saveSalesOrder(db, createSalesOrder({
        id: newId(), hubId, customerRef: p.tenantDID ?? "lease-draft", ...(p.tenantDID ? { customerDid: p.tenantDID } : {}),
        currency: "ZAR", // a lease is always priced in rand
        lines: [{ id: newId(), sku: p.propertyId, description: p.propertyId, quantity: 1, unitPriceMinor: toMinor(p.monthlyRentZAR) }],
        // The tool takes rand; the domain stores the rent in cents.
        lease: { leaseStartDate: p.leaseStartDate, leaseEndDate: p.leaseEndDate, monthlyRentZAR: toMinor(p.monthlyRentZAR) },
        now: now(),
      }));
      return { leaseId: order.id, status: order.status, propertyId: p.propertyId, leaseStartDate: p.leaseStartDate, leaseEndDate: p.leaseEndDate, monthlyRentMinor: toMinor(p.monthlyRentZAR) };
    }),

    forecast_harvest: notSupported("forecast_harvest"),
    create_menu_item: notSupported("create_menu_item"),
    check_reservation_availability: guarded((p) => {
      // Seats only: no guest names or phones go to the agent.
      const a = reservationAvailability(db, hubId, { date: p.date, partySize: p.partySize }, now());
      return { date: a.date, open: a.open, partySize: a.partySize, maxParty: a.maxParty, slots: a.slots };
    }),
    create_job_card: notSupported("create_job_card"),
  };
}
