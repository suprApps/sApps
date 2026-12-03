-- Custody events now carry the reporting Hub's signature so any Hub can forward them.
-- Both tables are rebuilt without copying rows: the old rows have no signature and cannot be
-- given one (nothing has shipped yet; unsigned history is not trustworthy by design).
-- Dropping shipment_events drops its append-only triggers, so they are recreated at the end.
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_pending_custody_events` (
	`id` text PRIMARY KEY NOT NULL,
	`shipment_id` text NOT NULL,
	`sequence_number` integer NOT NULL,
	`transaction_id` text NOT NULL,
	`from_hub` text NOT NULL,
	`to_hub` text NOT NULL,
	`event_kind` text NOT NULL,
	`location` text,
	`signed_by` text NOT NULL,
	`signature` text NOT NULL,
	`occurred_at` text NOT NULL,
	`queued_at` text NOT NULL,
	CONSTRAINT "pending_custody_seq_positive" CHECK("__new_pending_custody_events"."sequence_number" >= 1),
	CONSTRAINT "pending_custody_signature_present" CHECK(length("__new_pending_custody_events"."signature") > 0),
	CONSTRAINT "pending_custody_kind_valid" CHECK("__new_pending_custody_events"."event_kind" in ('dispatched','in_transit','received','exception'))
);
--> statement-breakpoint
DROP TABLE `pending_custody_events`;--> statement-breakpoint
ALTER TABLE `__new_pending_custody_events` RENAME TO `pending_custody_events`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE UNIQUE INDEX `pending_custody_events_transaction_id_unique` ON `pending_custody_events` (`transaction_id`);--> statement-breakpoint
CREATE INDEX `pending_custody_shipment_idx` ON `pending_custody_events` (`shipment_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `pending_custody_shipment_seq_uq` ON `pending_custody_events` (`shipment_id`,`sequence_number`);--> statement-breakpoint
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
	`signature` text NOT NULL,
	`occurred_at` text NOT NULL,
	`created_at` text NOT NULL,
	CONSTRAINT "shipment_events_seq_positive" CHECK("__new_shipment_events"."sequence_number" >= 1),
	CONSTRAINT "shipment_events_signature_present" CHECK(length("__new_shipment_events"."signature") > 0),
	CONSTRAINT "shipment_events_kind_valid" CHECK("__new_shipment_events"."event_kind" in ('dispatched','in_transit','received','exception')),
	CONSTRAINT "shipment_events_first_is_dispatch" CHECK(("__new_shipment_events"."sequence_number" = 1) = ("__new_shipment_events"."event_kind" = 'dispatched'))
);
--> statement-breakpoint
DROP TABLE `shipment_events`;--> statement-breakpoint
ALTER TABLE `__new_shipment_events` RENAME TO `shipment_events`;--> statement-breakpoint
CREATE UNIQUE INDEX `shipment_events_transaction_id_unique` ON `shipment_events` (`transaction_id`);--> statement-breakpoint
CREATE INDEX `shipment_events_shipment_idx` ON `shipment_events` (`shipment_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `shipment_events_shipment_seq_uq` ON `shipment_events` (`shipment_id`,`sequence_number`);--> statement-breakpoint
CREATE TRIGGER `shipment_events_no_update`
BEFORE UPDATE ON `shipment_events`
BEGIN
	SELECT RAISE(ABORT, 'shipment_events is append-only: UPDATE is not allowed');
END;
--> statement-breakpoint
CREATE TRIGGER `shipment_events_no_delete`
BEFORE DELETE ON `shipment_events`
BEGIN
	SELECT RAISE(ABORT, 'shipment_events is append-only: DELETE is not allowed');
END;
