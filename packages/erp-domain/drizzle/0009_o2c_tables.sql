CREATE TABLE `customer_invoice_lines` (
	`id` text PRIMARY KEY NOT NULL,
	`invoice_id` text NOT NULL,
	`order_line_id` text NOT NULL,
	`quantity` real NOT NULL,
	`unit_price_minor` integer NOT NULL,
	`line_total_minor` integer NOT NULL,
	FOREIGN KEY (`invoice_id`) REFERENCES `customer_invoices`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`order_line_id`) REFERENCES `sales_order_lines`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "customer_invoice_lines_qty_positive" CHECK("customer_invoice_lines"."quantity" > 0),
	CONSTRAINT "customer_invoice_lines_amount_nonneg" CHECK("customer_invoice_lines"."unit_price_minor" >= 0 and "customer_invoice_lines"."line_total_minor" >= 0)
);
--> statement-breakpoint
CREATE INDEX `customer_invoice_lines_invoice_idx` ON `customer_invoice_lines` (`invoice_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `customer_invoice_lines_invoice_order_line_uq` ON `customer_invoice_lines` (`invoice_id`,`order_line_id`);--> statement-breakpoint
CREATE TABLE `customer_invoices` (
	`id` text PRIMARY KEY NOT NULL,
	`order_id` text NOT NULL,
	`invoice_number` text NOT NULL,
	`currency` text NOT NULL,
	`status` text DEFAULT 'issued' NOT NULL,
	`total_minor` integer NOT NULL,
	`issued_at` text NOT NULL,
	`due_at` text,
	FOREIGN KEY (`order_id`) REFERENCES `sales_orders`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "customer_invoices_status_valid" CHECK("customer_invoices"."status" in ('issued','paid','void')),
	CONSTRAINT "customer_invoices_total_nonneg" CHECK("customer_invoices"."total_minor" >= 0)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `customer_invoices_invoice_number_unique` ON `customer_invoices` (`invoice_number`);--> statement-breakpoint
CREATE INDEX `customer_invoices_order_idx` ON `customer_invoices` (`order_id`);--> statement-breakpoint
CREATE TABLE `dispatch_lines` (
	`id` text PRIMARY KEY NOT NULL,
	`dispatch_id` text NOT NULL,
	`order_line_id` text NOT NULL,
	`quantity` real NOT NULL,
	`lot_id` text,
	FOREIGN KEY (`dispatch_id`) REFERENCES `dispatch_records`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`order_line_id`) REFERENCES `sales_order_lines`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "dispatch_lines_qty_positive" CHECK("dispatch_lines"."quantity" > 0)
);
--> statement-breakpoint
CREATE INDEX `dispatch_lines_dispatch_idx` ON `dispatch_lines` (`dispatch_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `dispatch_lines_dispatch_order_line_uq` ON `dispatch_lines` (`dispatch_id`,`order_line_id`);--> statement-breakpoint
CREATE TABLE `dispatch_records` (
	`id` text PRIMARY KEY NOT NULL,
	`order_id` text NOT NULL,
	`dispatched_by` text NOT NULL,
	`dispatched_at` text NOT NULL,
	`shipment_id` text,
	FOREIGN KEY (`order_id`) REFERENCES `sales_orders`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `dispatch_records_order_idx` ON `dispatch_records` (`order_id`);--> statement-breakpoint
CREATE TABLE `invoice_amendments` (
	`id` text PRIMARY KEY NOT NULL,
	`invoice_id` text NOT NULL,
	`invoice_line_id` text NOT NULL,
	`field` text NOT NULL,
	`old_value` real NOT NULL,
	`new_value` real NOT NULL,
	`reason` text NOT NULL,
	`amended_by` text NOT NULL,
	`amended_at` text NOT NULL,
	FOREIGN KEY (`invoice_id`) REFERENCES `customer_invoices`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`invoice_line_id`) REFERENCES `customer_invoice_lines`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "invoice_amendments_field_valid" CHECK("invoice_amendments"."field" in ('price','quantity')),
	CONSTRAINT "invoice_amendments_reason_present" CHECK(length(trim("invoice_amendments"."reason")) > 0),
	CONSTRAINT "invoice_amendments_value_changed" CHECK("invoice_amendments"."old_value" <> "invoice_amendments"."new_value")
);
--> statement-breakpoint
CREATE INDEX `invoice_amendments_invoice_idx` ON `invoice_amendments` (`invoice_id`);--> statement-breakpoint
CREATE TABLE `leases` (
	`order_id` text PRIMARY KEY NOT NULL,
	`lease_start_date` text NOT NULL,
	`lease_end_date` text NOT NULL,
	`monthly_rent_zar` integer NOT NULL,
	FOREIGN KEY (`order_id`) REFERENCES `sales_orders`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "leases_end_after_start" CHECK("leases"."lease_end_date" > "leases"."lease_start_date"),
	CONSTRAINT "leases_rent_nonneg" CHECK("leases"."monthly_rent_zar" >= 0)
);
--> statement-breakpoint
CREATE TABLE `sales_order_lines` (
	`id` text PRIMARY KEY NOT NULL,
	`order_id` text NOT NULL,
	`sku` text NOT NULL,
	`description` text NOT NULL,
	`quantity` real NOT NULL,
	`unit_price_minor` integer NOT NULL,
	`line_total_minor` integer NOT NULL,
	FOREIGN KEY (`order_id`) REFERENCES `sales_orders`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "sales_order_lines_qty_positive" CHECK("sales_order_lines"."quantity" > 0),
	CONSTRAINT "sales_order_lines_price_nonneg" CHECK("sales_order_lines"."unit_price_minor" >= 0 and "sales_order_lines"."line_total_minor" >= 0)
);
--> statement-breakpoint
CREATE INDEX `sales_order_lines_order_idx` ON `sales_order_lines` (`order_id`);--> statement-breakpoint
CREATE TABLE `sales_orders` (
	`id` text PRIMARY KEY NOT NULL,
	`hub_id` text NOT NULL,
	`customer_ref` text NOT NULL,
	`customer_did` text,
	`variant` text DEFAULT 'Standard' NOT NULL,
	`status` text DEFAULT 'draft' NOT NULL,
	`currency` text NOT NULL,
	`total_minor` integer NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	CONSTRAINT "sales_orders_variant_valid" CHECK("sales_orders"."variant" in ('Standard','Lease')),
	CONSTRAINT "sales_orders_status_valid" CHECK("sales_orders"."status" in ('draft','confirmed','dispatched','invoiced','paid','cancelled')),
	CONSTRAINT "sales_orders_total_nonneg" CHECK("sales_orders"."total_minor" >= 0)
);
--> statement-breakpoint
CREATE INDEX `sales_orders_status_idx` ON `sales_orders` (`status`);--> statement-breakpoint
CREATE INDEX `sales_orders_customer_idx` ON `sales_orders` (`customer_ref`);