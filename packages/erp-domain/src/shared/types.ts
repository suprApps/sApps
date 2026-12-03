/**
 * Shared ERP domain types.
 *
 * Re-exports the canonical enums from @sapps/shared-schemas plus
 * transaction status types used across modules.
 *
 * TASK-ERP-001
 */

export { Vertical, ErpModule } from '@sapps/shared-schemas';

/** Order-to-Cash order status FSM states. */
export type O2CStatus =
  | 'open'
  | 'accepted'
  | 'picking'
  | 'packed'
  | 'dispatched'
  | 'delivered'
  | 'completed'
  | 'cancelled';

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
