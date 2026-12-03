CREATE TABLE `pending_custody_events` (
	`id` text PRIMARY KEY NOT NULL,
	`shipment_id` text NOT NULL,
	`sequence_number` integer NOT NULL,
	`transaction_id` text NOT NULL,
	`from_hub` text NOT NULL,
	`to_hub` text NOT NULL,
	`event_kind` text NOT NULL,
	`location` text,
	`signed_by` text NOT NULL,
	`occurred_at` text NOT NULL,
	`queued_at` text NOT NULL,
	CONSTRAINT "pending_custody_seq_positive" CHECK("pending_custody_events"."sequence_number" >= 1),
	CONSTRAINT "pending_custody_kind_valid" CHECK("pending_custody_events"."event_kind" in ('dispatched','in_transit','received','exception'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `pending_custody_events_transaction_id_unique` ON `pending_custody_events` (`transaction_id`);--> statement-breakpoint
CREATE INDEX `pending_custody_shipment_idx` ON `pending_custody_events` (`shipment_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `pending_custody_shipment_seq_uq` ON `pending_custody_events` (`shipment_id`,`sequence_number`);--> statement-breakpoint
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_shipment_events` (
	`id` text PRIMARY KEY NOT NULL,
	`shipment_id` text NOT NULL,
	`sequence_number` integer NOT NULL,
	`transaction_id` text NOT NULL,
	`from_hub` text NOT NULL,
	`to_hub` text NOT NULL,
	`event_kind` text NOT NULL,
	`location` text,
	`signed_by` text NOT NULL,
	`occurred_at` text NOT NULL,
	`created_at` text NOT NULL,
	CONSTRAINT "shipment_events_seq_positive" CHECK("__new_shipment_events"."sequence_number" >= 1),
	CONSTRAINT "shipment_events_kind_valid" CHECK("__new_shipment_events"."event_kind" in ('dispatched','in_transit','received','exception')),
	CONSTRAINT "shipment_events_first_is_dispatch" CHECK(("__new_shipment_events"."sequence_number" = 1) = ("__new_shipment_events"."event_kind" = 'dispatched'))
);
--> statement-breakpoint
-- No INSERT ... SELECT here on purpose: the old shipment_events (0000) had no shipment id,
-- sequence number or occurred_at, and no code ever wrote to it, so it is replaced, not copied.
DROP TABLE `shipment_events`;--> statement-breakpoint
ALTER TABLE `__new_shipment_events` RENAME TO `shipment_events`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE UNIQUE INDEX `shipment_events_transaction_id_unique` ON `shipment_events` (`transaction_id`);--> statement-breakpoint
CREATE INDEX `shipment_events_shipment_idx` ON `shipment_events` (`shipment_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `shipment_events_shipment_seq_uq` ON `shipment_events` (`shipment_id`,`sequence_number`);