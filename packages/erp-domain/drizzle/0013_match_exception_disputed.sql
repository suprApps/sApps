PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_match_exceptions` (
	`id` text PRIMARY KEY NOT NULL,
	`po_id` text NOT NULL,
	`grn_id` text NOT NULL,
	`invoice_id` text NOT NULL,
	`po_line_id` text NOT NULL,
	`field` text NOT NULL,
	`po_value` real NOT NULL,
	`grn_value` real NOT NULL,
	`invoice_value` real NOT NULL,
	`status` text DEFAULT 'open' NOT NULL,
	`created_at` text NOT NULL,
	`resolved_at` text,
	FOREIGN KEY (`po_id`) REFERENCES `purchase_orders`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`grn_id`) REFERENCES `grns`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`invoice_id`) REFERENCES `supplier_invoices`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`po_line_id`) REFERENCES `purchase_order_lines`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "match_exceptions_field_valid" CHECK("__new_match_exceptions"."field" in ('quantity','price')),
	CONSTRAINT "match_exceptions_status_valid" CHECK("__new_match_exceptions"."status" in ('open','resolved','disputed')),
	CONSTRAINT "match_exceptions_resolved_at_valid" CHECK(("__new_match_exceptions"."status" = 'open') = ("__new_match_exceptions"."resolved_at" is null))
);
--> statement-breakpoint
INSERT INTO `__new_match_exceptions`("id", "po_id", "grn_id", "invoice_id", "po_line_id", "field", "po_value", "grn_value", "invoice_value", "status", "created_at", "resolved_at") SELECT "id", "po_id", "grn_id", "invoice_id", "po_line_id", "field", "po_value", "grn_value", "invoice_value", "status", "created_at", "resolved_at" FROM `match_exceptions`;--> statement-breakpoint
DROP TABLE `match_exceptions`;--> statement-breakpoint
ALTER TABLE `__new_match_exceptions` RENAME TO `match_exceptions`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE INDEX `match_exceptions_invoice_idx` ON `match_exceptions` (`invoice_id`);--> statement-breakpoint
CREATE INDEX `match_exceptions_status_idx` ON `match_exceptions` (`status`);