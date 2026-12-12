CREATE TABLE `backorders` (
	`id` text PRIMARY KEY NOT NULL,
	`order_id` text NOT NULL,
	`order_line_id` text NOT NULL,
	`hub_id` text NOT NULL,
	`sku` text NOT NULL,
	`inventory_id` text NOT NULL,
	`quantity` real NOT NULL,
	`status` text DEFAULT 'open' NOT NULL,
	`created_at` text NOT NULL,
	`ready_at` text,
	`ready_by_grn_id` text,
	`fulfilled_at` text,
	FOREIGN KEY (`order_id`) REFERENCES `sales_orders`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`order_line_id`) REFERENCES `sales_order_lines`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`inventory_id`) REFERENCES `inventory`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "backorders_quantity_positive" CHECK("backorders"."quantity" > 0),
	CONSTRAINT "backorders_status_valid" CHECK("backorders"."status" in ('open','ready','fulfilled'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `backorders_order_line_id_unique` ON `backorders` (`order_line_id`);--> statement-breakpoint
CREATE INDEX `backorders_order_idx` ON `backorders` (`order_id`);--> statement-breakpoint
CREATE INDEX `backorders_status_idx` ON `backorders` (`status`);