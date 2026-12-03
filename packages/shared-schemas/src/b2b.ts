import { z } from "zod";
import { VerticalSchema, ErpModuleSchema } from "./verticals.js";

/** Canonical cross-Hub B2B transaction envelope.
 *  @context "https://sApps.io/vocab/v1"
 *  Both Hubs MUST validate on receipt before mutating local state. */
export const B2BTransactionSchema = z.object({
  "@context": z.literal("https://sApps.io/vocab/v1"),
  type: z.literal("B2BTransaction"),
  transactionId: z.string().uuid(),
  fromHub: z.string().startsWith("did:"),
  toHub: z.string().startsWith("did:"),
  vertical: VerticalSchema,
  module: ErpModuleSchema,
  payload: z.record(z.string(), z.unknown()), // validated per-module by ERP domain
  signedBy: z.string(),
  timestamp: z.string().datetime(),
});
export type B2BTransaction = z.infer<typeof B2BTransactionSchema>;
