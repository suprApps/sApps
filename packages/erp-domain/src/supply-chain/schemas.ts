/**
 * Supply-chain zod schemas — TASK-ERP-050.
 * Field names mirror the drizzle tables in src/db/schema.ts.
 *
 * A shipment's custody log is numbered 1, 2, 3 ... per shipment with no gaps.
 * Event 1 is always `dispatched`, and `dispatched` is only ever event 1.
 */

import { z } from "zod";

export const SHIPMENT_EVENT_KINDS = ["dispatched", "in_transit", "received", "exception"] as const;
export type ShipmentEventKind = (typeof SHIPMENT_EVENT_KINDS)[number];

const id = z.string().uuid();
const did = z.string().startsWith("did:").min(9);

export const ShipmentEventSchema = z
  .object({
    id,
    shipmentId: id,
    sequenceNumber: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
    transactionId: id, // the B2B transaction that carried the event
    fromHub: did, // Hub reporting the event
    toHub: did, // Hub the goods are going to
    eventKind: z.enum(SHIPMENT_EVENT_KINDS),
    location: z.string().min(1).max(200).optional(),
    signedBy: z.string().min(1), // actor key reference
    occurredAt: z.string().datetime(),
  })
  .refine((e) => (e.sequenceNumber === 1) === (e.eventKind === "dispatched"), {
    message: "event 1 must be 'dispatched', and 'dispatched' is only valid as event 1",
    path: ["eventKind"],
  });
export type ShipmentEvent = z.infer<typeof ShipmentEventSchema>;

export const CustodyChainSchema = z
  .object({
    shipmentId: id,
    events: z.array(ShipmentEventSchema).min(1),
  })
  .superRefine((chain, ctx) => {
    chain.events.forEach((e, i) => {
      if (e.shipmentId !== chain.shipmentId) {
        ctx.addIssue({ code: "custom", path: ["events", i, "shipmentId"], message: "event belongs to a different shipment" });
      }
      if (e.sequenceNumber !== i + 1) {
        ctx.addIssue({ code: "custom", path: ["events", i, "sequenceNumber"], message: `expected sequence ${i + 1}, found ${e.sequenceNumber}` });
      }
    });
    if (new Set(chain.events.map((e) => e.id)).size !== chain.events.length) {
      ctx.addIssue({ code: "custom", path: ["events"], message: "event ids must be unique" });
    }
    if (new Set(chain.events.map((e) => e.transactionId)).size !== chain.events.length) {
      ctx.addIssue({ code: "custom", path: ["events"], message: "transaction ids must be unique" });
    }
  });
export type CustodyChain = z.infer<typeof CustodyChainSchema>;

/** Hubs that appear in the chain, as reporter or destination. Only these may query it. */
export function custodyParties(chain: CustodyChain): string[] {
  return [...new Set(chain.events.flatMap((e) => [e.fromHub, e.toHub]))].sort();
}
