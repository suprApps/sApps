/**
 * Shared ERP domain types.
 *
 * Re-exports the canonical enums from @sapps/shared-schemas plus
 * transaction status types used across modules.
 *
 * TASK-ERP-001
 */

// Type-only: both are types in shared-schemas, so a plain re-export fails when run as plain ESM.
export type { Vertical, ErpModule } from '@sapps/shared-schemas';

/** O2CStatus lives in order-to-cash/fsm.ts (canonical). */

/** Procure-to-Pay PO status FSM states. */
export type P2PStatus =
  | 'draft'
  | 'pending'
  | 'confirmed'
  | 'partially_received'
  | 'received'
  | 'invoiced'
  | 'paid'
  | 'closed'
  | 'cancelled';

/** Generic transaction status for async B2B messages. */
export type TransactionStatus =
  | 'pending'
  | 'sent'
  | 'delivered'
  | 'failed'
  | 'retrying';
