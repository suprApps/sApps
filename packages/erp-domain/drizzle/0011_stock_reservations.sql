CREATE TABLE `stock_reservations` (
	`id` text PRIMARY KEY NOT NULL,
	`order_id` text NOT NULL,
	`order_line_id` text NOT NULL,
	`inventory_id` text NOT NULL,
	`quantity` real NOT NULL,
	`reserved` real NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`order_id`) REFERENCES `sales_orders`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`order_line_id`) REFERENCES `sales_order_lines`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`inventory_id`) REFERENCES `inventory`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "stock_reservations_quantity_positive" CHECK("stock_reservations"."quantity" > 0),
	CONSTRAINT "stock_reservations_reserved_in_range" CHECK("stock_reservations"."reserved" >= 0 and "stock_reservations"."reserved" <= "stock_reservations"."quantity")
);
--> statement-breakpoint
CREATE UNIQUE INDEX `stock_reservations_order_line_id_unique` ON `stock_reservations` (`order_line_id`);--> statement-breakpoint
CREATE INDEX `stock_reservations_inventory_idx` ON `stock_reservations` (`inventory_id`);--> statement-breakpoint
CREATE INDEX `stock_reservations_order_idx` ON `stock_reservations` (`order_id`);