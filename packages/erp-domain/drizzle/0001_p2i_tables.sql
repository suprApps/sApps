CREATE TABLE `lots` (
	`lot_id` text PRIMARY KEY NOT NULL,
	`hub_id` text NOT NULL,
	`inventory_id` text NOT NULL,
	`quantity` real NOT NULL,
	`unit` text NOT NULL,
	`produced_at` text NOT NULL,
	`expires_at` text,
	`metadata` text,
	`created_at` text NOT NULL,
	FOREIGN KEY (`inventory_id`) REFERENCES `inventory`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "lots_quantity_positive" CHECK("lots"."quantity" > 0)
);
--> statement-breakpoint
CREATE INDEX `lots_inventory_idx` ON `lots` (`inventory_id`);--> statement-breakpoint
CREATE TABLE `production_plans` (
	`plan_id` text PRIMARY KEY NOT NULL,
	`hub_id` text NOT NULL,
	`bom_id` text NOT NULL,
	`target_qty` real NOT NULL,
	`unit` text NOT NULL,
	`scheduled_at` text NOT NULL,
	`status` text DEFAULT 'draft' NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	CONSTRAINT "production_plans_qty_positive" CHECK("production_plans"."target_qty" > 0),
	CONSTRAINT "production_plans_status_valid" CHECK("production_plans"."status" in ('draft','active','completed','cancelled'))
);
--> statement-breakpoint
CREATE INDEX `production_plans_status_idx` ON `production_plans` (`status`);--> statement-breakpoint
ALTER TABLE `inventory_transactions` ADD `reason` text DEFAULT 'adjustment' NOT NULL;