ALTER TABLE `sales_orders` ADD `channel` text;--> statement-breakpoint
ALTER TABLE `sales_orders` ADD `channel_kind` text;--> statement-breakpoint
ALTER TABLE `sales_orders` ADD `external_ref` text;--> statement-breakpoint
CREATE UNIQUE INDEX `sales_orders_channel_ref_uq` ON `sales_orders` (`channel`,`external_ref`);