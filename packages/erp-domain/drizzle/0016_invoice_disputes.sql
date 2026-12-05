CREATE TABLE `inbound_invoice_disputes` (
	`buyer_did` text NOT NULL,
	`dispute_id` text NOT NULL,
	`po_id` text NOT NULL,
	`invoice_number` text NOT NULL,
	`sku` text NOT NULL,
	`field` text NOT NULL,
	`po_value` real NOT NULL,
	`grn_value` real NOT NULL,
	`invoice_value` real NOT NULL,
	`disputed_at` text NOT NULL,
	`received_at` text NOT NULL,
	PRIMARY KEY(`buyer_did`, `dispute_id`),
	FOREIGN KEY (`buyer_did`,`po_id`) REFERENCES `inbound_purchase_orders`(`buyer_did`,`po_id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "inbound_invoice_disputes_field_valid" CHECK("inbound_invoice_disputes"."field" in ('quantity','price'))
);
