CREATE TABLE `guest_orders` (
	`reference` text PRIMARY KEY NOT NULL,
	`order_id` text NOT NULL,
	`guest_name` text NOT NULL,
	`guest_phone` text NOT NULL,
	`note` text,
	`created_at` text NOT NULL,
	FOREIGN KEY (`order_id`) REFERENCES `sales_orders`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "guest_orders_name_valid" CHECK(length(trim("guest_orders"."guest_name")) between 1 and 80),
	CONSTRAINT "guest_orders_phone_valid" CHECK(length("guest_orders"."guest_phone") between 6 and 20)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `guest_orders_order_id_unique` ON `guest_orders` (`order_id`);--> statement-breakpoint
CREATE TABLE `menu_items` (
	`id` text PRIMARY KEY NOT NULL,
	`hub_id` text NOT NULL,
	`name` text NOT NULL,
	`description` text DEFAULT '' NOT NULL,
	`category` text,
	`price_minor` integer NOT NULL,
	`currency` text DEFAULT 'ZAR' NOT NULL,
	`available` integer DEFAULT true NOT NULL,
	`position` integer DEFAULT 0 NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	CONSTRAINT "menu_items_name_valid" CHECK(length(trim("menu_items"."name")) between 1 and 100),
	CONSTRAINT "menu_items_description_valid" CHECK(length("menu_items"."description") <= 500),
	CONSTRAINT "menu_items_price_nonneg" CHECK("menu_items"."price_minor" >= 0)
);
--> statement-breakpoint
CREATE INDEX `menu_items_hub_idx` ON `menu_items` (`hub_id`,`position`);