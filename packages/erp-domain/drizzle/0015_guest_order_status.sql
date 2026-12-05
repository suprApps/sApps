PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_guest_orders` (
	`reference` text PRIMARY KEY NOT NULL,
	`order_id` text NOT NULL,
	`guest_name` text NOT NULL,
	`guest_phone` text NOT NULL,
	`note` text,
	`created_at` text NOT NULL,
	`status_token_hash` text,
	`decided_at` text,
	`decline_reason` text,
	FOREIGN KEY (`order_id`) REFERENCES `sales_orders`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "guest_orders_name_valid" CHECK(length(trim("__new_guest_orders"."guest_name")) between 1 and 80),
	CONSTRAINT "guest_orders_phone_valid" CHECK(length("__new_guest_orders"."guest_phone") between 6 and 20),
	CONSTRAINT "guest_orders_reason_valid" CHECK("__new_guest_orders"."decline_reason" is null or length("__new_guest_orders"."decline_reason") <= 200)
);
--> statement-breakpoint
INSERT INTO `__new_guest_orders`("reference", "order_id", "guest_name", "guest_phone", "note", "created_at", "status_token_hash", "decided_at", "decline_reason") SELECT "reference", "order_id", "guest_name", "guest_phone", "note", "created_at", NULL, NULL, NULL FROM `guest_orders`;--> statement-breakpoint
DROP TABLE `guest_orders`;--> statement-breakpoint
ALTER TABLE `__new_guest_orders` RENAME TO `guest_orders`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE UNIQUE INDEX `guest_orders_order_id_unique` ON `guest_orders` (`order_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `guest_orders_status_token_hash_unique` ON `guest_orders` (`status_token_hash`);