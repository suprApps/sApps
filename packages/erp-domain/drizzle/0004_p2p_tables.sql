CREATE TABLE `grn_lines` (
	`id` text PRIMARY KEY NOT NULL,
	`grn_id` text NOT NULL,
	`po_line_id` text NOT NULL,
	`received` real NOT NULL,
	`lot_id` text,
	FOREIGN KEY (`grn_id`) REFERENCES `grns`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`po_line_id`) REFERENCES `purchase_order_lines`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "grn_lines_received_positive" CHECK("grn_lines"."received" > 0)
);
--> statement-breakpoint
CREATE INDEX `grn_lines_grn_idx` ON `grn_lines` (`grn_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `grn_lines_grn_po_line_uq` ON `grn_lines` (`grn_id`,`po_line_id`);--> statement-breakpoint
CREATE TABLE `match_exceptions` (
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
	CONSTRAINT "match_exceptions_field_valid" CHECK("match_exceptions"."field" in ('quantity','price')),
	CONSTRAINT "match_exceptions_status_valid" CHECK("match_exceptions"."status" in ('open','resolved')),
	CONSTRAINT "match_exceptions_resolved_at_valid" CHECK(("match_exceptions"."status" = 'resolved') = ("match_exceptions"."resolved_at" is not null))
);
--> statement-breakpoint
CREATE INDEX `match_exceptions_invoice_idx` ON `match_exceptions` (`invoice_id`);--> statement-breakpoint
CREATE INDEX `match_exceptions_status_idx` ON `match_exceptions` (`status`);--> statement-breakpoint
CREATE TABLE `supplier_invoice_lines` (
	`id` text PRIMARY KEY NOT NULL,
	`invoice_id` text NOT NULL,
	`po_line_id` text NOT NULL,
	`quantity` real NOT NULL,
	`unit_price_minor` integer NOT NULL,
	FOREIGN KEY (`invoice_id`) REFERENCES `supplier_invoices`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`po_line_id`) REFERENCES `purchase_order_lines`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "supplier_invoice_lines_qty_positive" CHECK("supplier_invoice_lines"."quantity" > 0),
	CONSTRAINT "supplier_invoice_lines_price_nonneg" CHECK("supplier_invoice_lines"."unit_price_minor" >= 0)
);
--> statement-breakpoint
CREATE INDEX `supplier_invoice_lines_invoice_idx` ON `supplier_invoice_lines` (`invoice_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `supplier_invoice_lines_invoice_po_line_uq` ON `supplier_invoice_lines` (`invoice_id`,`po_line_id`);--> statement-breakpoint
CREATE TABLE `supplier_invoices` (
	`id` text PRIMARY KEY NOT NULL,
	`po_id` text NOT NULL,
	`supplier_did` text NOT NULL,
	`invoice_number` text NOT NULL,
	`currency` text NOT NULL,
	`total_minor` integer NOT NULL,
	`issued_at` text NOT NULL,
	`created_at` text NOT NULL,
	FOREIGN KEY (`po_id`) REFERENCES `purchase_orders`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "supplier_invoices_total_nonneg" CHECK("supplier_invoices"."total_minor" >= 0)
);
--> statement-breakpoint
CREATE INDEX `supplier_invoices_po_idx` ON `supplier_invoices` (`po_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `supplier_invoices_supplier_number_uq` ON `supplier_invoices` (`supplier_did`,`invoice_number`);