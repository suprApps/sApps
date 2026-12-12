CREATE TABLE `order_exceptions` (
	`id` text PRIMARY KEY NOT NULL,
	`order_id` text NOT NULL,
	`state` text NOT NULL,
	`step` text NOT NULL,
	`code` text NOT NULL,
	`message` text NOT NULL,
	`status` text DEFAULT 'open' NOT NULL,
	`occurrences` integer DEFAULT 1 NOT NULL,
	`opened_at` text NOT NULL,
	`last_seen_at` text NOT NULL,
	`resolved_at` text,
	`resolved_by` text,
	FOREIGN KEY (`order_id`) REFERENCES `sales_orders`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "order_exceptions_state_valid" CHECK("order_exceptions"."state" in ('stock_short','shipment_failed','invoice_mismatch','payment_unmatched')),
	CONSTRAINT "order_exceptions_status_valid" CHECK("order_exceptions"."status" in ('open','resolved'))
);
--> statement-breakpoint
CREATE INDEX `order_exceptions_order_idx` ON `order_exceptions` (`order_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `order_exceptions_open_unique` ON `order_exceptions` (`order_id`,`state`) WHERE "order_exceptions"."status" = 'open';