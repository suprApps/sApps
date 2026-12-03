CREATE TABLE `billing_events` (
	`id` text PRIMARY KEY NOT NULL,
	`hub_id` text NOT NULL,
	`event_type` text NOT NULL,
	`active_seat_count` integer NOT NULL,
	`seat_blocks_billed` integer NOT NULL,
	`charge_zar` integer NOT NULL,
	`billing_month` text NOT NULL,
	`created_at` text NOT NULL,
	FOREIGN KEY (`hub_id`) REFERENCES `hubs`(`hub_id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "billing_events_amounts_nonneg" CHECK("billing_events"."active_seat_count" >= 0 and "billing_events"."seat_blocks_billed" >= 0 and "billing_events"."charge_zar" >= 0),
	CONSTRAINT "billing_events_month_format" CHECK("billing_events"."billing_month" glob '[0-9][0-9][0-9][0-9]-[0-1][0-9]')
);
--> statement-breakpoint
CREATE INDEX `billing_events_hub_month_idx` ON `billing_events` (`hub_id`,`billing_month`);--> statement-breakpoint
CREATE TABLE `hub_users` (
	`did` text PRIMARY KEY NOT NULL,
	`hub_id` text NOT NULL,
	`name` text NOT NULL,
	`role` text NOT NULL,
	`status` text DEFAULT 'active' NOT NULL,
	`bootstrap` integer DEFAULT false NOT NULL,
	`added_at` text NOT NULL,
	`deactivated_at` text,
	FOREIGN KEY (`hub_id`) REFERENCES `hubs`(`hub_id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "hub_users_role_valid" CHECK("hub_users"."role" in ('owner','admin','staff')),
	CONSTRAINT "hub_users_status_valid" CHECK("hub_users"."status" in ('active','deactivated')),
	CONSTRAINT "hub_users_deactivated_at_consistent" CHECK(("hub_users"."status" = 'deactivated') = ("hub_users"."deactivated_at" is not null))
);
--> statement-breakpoint
CREATE INDEX `hub_users_hub_idx` ON `hub_users` (`hub_id`);--> statement-breakpoint
CREATE TABLE `hubs` (
	`hub_id` text PRIMARY KEY NOT NULL,
	`did` text NOT NULL,
	`name` text NOT NULL,
	`vertical` text NOT NULL,
	`status` text DEFAULT 'draft' NOT NULL,
	`seat_blocks_purchased` integer DEFAULT 0 NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	CONSTRAINT "hubs_status_valid" CHECK("hubs"."status" in ('draft','active','suspended','terminated')),
	CONSTRAINT "hubs_seat_blocks_nonneg" CHECK("hubs"."seat_blocks_purchased" >= 0)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `hubs_did_unique` ON `hubs` (`did`);--> statement-breakpoint
CREATE TABLE `outbound_queue` (
	`id` text PRIMARY KEY NOT NULL,
	`hub_id` text NOT NULL,
	`event_type` text NOT NULL,
	`payload` text NOT NULL,
	`idempotency_key` text NOT NULL,
	`status` text DEFAULT 'pending' NOT NULL,
	`created_at` text NOT NULL,
	`sent_at` text,
	`fail_reason` text,
	FOREIGN KEY (`hub_id`) REFERENCES `hubs`(`hub_id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "outbound_queue_status_valid" CHECK("outbound_queue"."status" in ('pending','sent','failed'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `outbound_queue_idempotency_key_unique` ON `outbound_queue` (`idempotency_key`);--> statement-breakpoint
CREATE TABLE `seat_purchase_events` (
	`id` text PRIMARY KEY NOT NULL,
	`hub_id` text NOT NULL,
	`blocks_added` integer NOT NULL,
	`status` text DEFAULT 'pending' NOT NULL,
	`emitted_at` text NOT NULL,
	`acked_at` text,
	FOREIGN KEY (`hub_id`) REFERENCES `hubs`(`hub_id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "seat_purchase_events_blocks_positive" CHECK("seat_purchase_events"."blocks_added" > 0),
	CONSTRAINT "seat_purchase_events_status_valid" CHECK("seat_purchase_events"."status" in ('pending','acked','failed')),
	CONSTRAINT "seat_purchase_events_acked_at_consistent" CHECK(("seat_purchase_events"."status" = 'acked') = ("seat_purchase_events"."acked_at" is not null))
);
--> statement-breakpoint
CREATE INDEX `seat_purchase_events_hub_idx` ON `seat_purchase_events` (`hub_id`);