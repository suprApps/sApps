ALTER TABLE `customer_invoice_lines` ADD `position` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX `customer_invoice_lines_invoice_position_uq` ON `customer_invoice_lines` (`invoice_id`,`position`);--> statement-breakpoint
ALTER TABLE `sales_order_lines` ADD `position` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX `sales_order_lines_order_position_uq` ON `sales_order_lines` (`order_id`,`position`);