CREATE TABLE `grns` (
	`id` text PRIMARY KEY NOT NULL,
	`po_id` text NOT NULL,
	`received_by` text NOT NULL,
	`received_at` text NOT NULL,
	`notes` text,
	FOREIGN KEY (`po_id`) REFERENCES `purchase_orders`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `inventory` (
	`id` text PRIMARY KEY NOT NULL,
	`hub_id` text NOT NULL,
	`sku` text NOT NULL,
	`description` text NOT NULL,
	`qty_on_hand` real DEFAULT 0 NOT NULL,
	`unit` text DEFAULT 'ea' NOT NULL,
	`lot_tracked` integer DEFAULT false NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `inventory_sku_idx` ON `inventory` (`sku`);--> statement-breakpoint
CREATE TABLE `inventory_transactions` (
	`id` text PRIMARY KEY NOT NULL,
	`inventory_id` text NOT NULL,
	`kind` text NOT NULL,
	`qty` real NOT NULL,
	`lot_id` text,
	`source_ref` text,
	`actor_did` text NOT NULL,
	`created_at` text NOT NULL,
	FOREIGN KEY (`inventory_id`) REFERENCES `inventory`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `order_events` (
	`id` text PRIMARY KEY NOT NULL,
	`order_id` text NOT NULL,
	`from_status` text NOT NULL,
	`to_status` text NOT NULL,
	`actor_did` text NOT NULL,
	`actor_role` text NOT NULL,
	`note` text,
	`created_at` text NOT NULL,
	FOREIGN KEY (`order_id`) REFERENCES `orders`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `order_events_order_idx` ON `order_events` (`order_id`);--> statement-breakpoint
CREATE TABLE `order_lines` (
	`id` text PRIMARY KEY NOT NULL,
	`order_id` text NOT NULL,
	`sku` text NOT NULL,
	`description` text NOT NULL,
	`quantity` real NOT NULL,
	`unit_price_minor` integer NOT NULL,
	`line_total_minor` integer NOT NULL,
	FOREIGN KEY (`order_id`) REFERENCES `orders`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `orders` (
	`id` text PRIMARY KEY NOT NULL,
	`from_hub` text NOT NULL,
	`to_hub` text NOT NULL,
	`vertical` text NOT NULL,
	`status` text DEFAULT 'open' NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	`accepted_at` text,
	`completed_at` text
);
--> statement-breakpoint
CREATE INDEX `orders_status_idx` ON `orders` (`status`);--> statement-breakpoint
CREATE INDEX `orders_from_hub_idx` ON `orders` (`from_hub`);--> statement-breakpoint
CREATE TABLE `outbound_b2b_queue` (
	`id` text PRIMARY KEY NOT NULL,
	`from_hub` text NOT NULL,
	`to_hub` text NOT NULL,
	`module` text NOT NULL,
	`transaction_id` text NOT NULL,
	`payload` text NOT NULL,
	`status` text DEFAULT 'pending' NOT NULL,
	`idempotency_key` text NOT NULL,
	`created_at` text NOT NULL,
	`sent_at` text,
	`fail_reason` text
);
--> statement-breakpoint
CREATE UNIQUE INDEX `outbound_b2b_queue_transaction_id_unique` ON `outbound_b2b_queue` (`transaction_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `outbound_b2b_queue_idempotency_key_unique` ON `outbound_b2b_queue` (`idempotency_key`);--> statement-breakpoint
CREATE TABLE `purchase_order_lines` (
	`id` text PRIMARY KEY NOT NULL,
	`po_id` text NOT NULL,
	`sku` text NOT NULL,
	`description` text NOT NULL,
	`quantity` real NOT NULL,
	`unit_price_minor` integer NOT NULL,
	`line_total_minor` integer NOT NULL,
	FOREIGN KEY (`po_id`) REFERENCES `purchase_orders`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `purchase_orders` (
	`id` text PRIMARY KEY NOT NULL,
	`hub_id` text NOT NULL,
	`supplier_did` text NOT NULL,
	`status` text DEFAULT 'draft' NOT NULL,
	`total_minor` integer DEFAULT 0 NOT NULL,
	`currency` text DEFAULT 'ZAR' NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `shipment_events` (
	`id` text PRIMARY KEY NOT NULL,
	`transaction_id` text NOT NULL,
	`from_hub` text NOT NULL,
	`to_hub` text NOT NULL,
	`event_kind` text NOT NULL,
	`location` text,
	`signed_by` text NOT NULL,
	`created_at` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `shipment_events_tx_idx` ON `shipment_events` (`transaction_id`);