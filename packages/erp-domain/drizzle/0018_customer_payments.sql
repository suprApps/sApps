CREATE TABLE `customer_payments` (
	`id` text PRIMARY KEY NOT NULL,
	`invoice_id` text NOT NULL,
	`reference` text NOT NULL,
	`currency` text NOT NULL,
	`amount_minor` integer NOT NULL,
	`applied_minor` integer NOT NULL,
	`credit_minor` integer DEFAULT 0 NOT NULL,
	`outcome` text NOT NULL,
	`received_at` text NOT NULL,
	FOREIGN KEY (`invoice_id`) REFERENCES `customer_invoices`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "customer_payments_outcome_valid" CHECK("customer_payments"."outcome" in ('exact','short','over')),
	CONSTRAINT "customer_payments_amount_valid" CHECK("customer_payments"."amount_minor" > 0 and "customer_payments"."applied_minor" >= 0 and "customer_payments"."credit_minor" >= 0)
);
--> statement-breakpoint
CREATE INDEX `customer_payments_invoice_idx` ON `customer_payments` (`invoice_id`);