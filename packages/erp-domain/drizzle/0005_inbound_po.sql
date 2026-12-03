CREATE TABLE `inbound_purchase_order_lines` (
	`buyer_did` text NOT NULL,
	`po_id` text NOT NULL,
	`line_id` text NOT NULL,
	`sku` text NOT NULL,
	`description` text NOT NULL,
	`quantity` real NOT NULL,
	`unit_price_minor` integer NOT NULL,
	`line_total_minor` integer NOT NULL,
	PRIMARY KEY(`buyer_did`, `po_id`, `line_id`),
	FOREIGN KEY (`buyer_did`,`po_id`) REFERENCES `inbound_purchase_orders`(`buyer_did`,`po_id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "inbound_po_lines_qty_positive" CHECK("inbound_purchase_order_lines"."quantity" > 0)
);
--> statement-breakpoint
CREATE TABLE `inbound_purchase_orders` (
	`buyer_did` text NOT NULL,
	`po_id` text NOT NULL,
	`supplier_did` text NOT NULL,
	`currency` text NOT NULL,
	`total_minor` integer NOT NULL,
	`status` text DEFAULT 'received' NOT NULL,
	`issued_at` text NOT NULL,
	`received_at` text NOT NULL,
	PRIMARY KEY(`buyer_did`, `po_id`),
	CONSTRAINT "inbound_po_status_valid" CHECK("inbound_purchase_orders"."status" in ('received','accepted','rejected')),
	CONSTRAINT "inbound_po_total_nonneg" CHECK("inbound_purchase_orders"."total_minor" >= 0)
);
