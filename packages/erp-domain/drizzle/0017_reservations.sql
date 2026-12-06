CREATE TABLE `reservation_hours` (
	`hub_id` text NOT NULL,
	`weekday` integer NOT NULL,
	`opens` text NOT NULL,
	`closes` text NOT NULL,
	PRIMARY KEY(`hub_id`, `weekday`),
	FOREIGN KEY (`hub_id`) REFERENCES `reservation_settings`(`hub_id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "reservation_hours_weekday_valid" CHECK("reservation_hours"."weekday" between 0 and 6),
	CONSTRAINT "reservation_hours_order_valid" CHECK("reservation_hours"."opens" < "reservation_hours"."closes")
);
--> statement-breakpoint
CREATE TABLE `reservation_settings` (
	`hub_id` text PRIMARY KEY NOT NULL,
	`time_zone` text NOT NULL,
	`slot_minutes` integer NOT NULL,
	`seats_per_slot` integer NOT NULL,
	`max_party` integer NOT NULL,
	`days_ahead` integer NOT NULL,
	`min_notice_minutes` integer NOT NULL,
	`updated_at` text NOT NULL,
	CONSTRAINT "reservation_settings_slot_valid" CHECK("reservation_settings"."slot_minutes" between 15 and 240),
	CONSTRAINT "reservation_settings_seats_valid" CHECK("reservation_settings"."seats_per_slot" between 1 and 500),
	CONSTRAINT "reservation_settings_party_valid" CHECK("reservation_settings"."max_party" between 1 and "reservation_settings"."seats_per_slot"),
	CONSTRAINT "reservation_settings_ahead_valid" CHECK("reservation_settings"."days_ahead" between 0 and 365),
	CONSTRAINT "reservation_settings_notice_valid" CHECK("reservation_settings"."min_notice_minutes" between 0 and 10080)
);
--> statement-breakpoint
CREATE TABLE `reservations` (
	`id` text PRIMARY KEY NOT NULL,
	`hub_id` text NOT NULL,
	`reference` text NOT NULL,
	`date` text NOT NULL,
	`time` text NOT NULL,
	`party_size` integer NOT NULL,
	`guest_name` text NOT NULL,
	`guest_phone` text NOT NULL,
	`note` text,
	`status` text DEFAULT 'waiting' NOT NULL,
	`status_token_hash` text NOT NULL,
	`decline_reason` text,
	`created_at` text NOT NULL,
	`decided_at` text,
	CONSTRAINT "reservations_status_valid" CHECK("reservations"."status" in ('waiting','accepted','declined')),
	CONSTRAINT "reservations_party_valid" CHECK("reservations"."party_size" between 1 and 500),
	CONSTRAINT "reservations_name_valid" CHECK(length(trim("reservations"."guest_name")) between 1 and 80),
	CONSTRAINT "reservations_phone_valid" CHECK(length("reservations"."guest_phone") between 6 and 20),
	CONSTRAINT "reservations_reason_valid" CHECK("reservations"."decline_reason" is null or length("reservations"."decline_reason") <= 200),
	CONSTRAINT "reservations_decided_valid" CHECK(("reservations"."status" = 'waiting') = ("reservations"."decided_at" is null))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `reservations_reference_unique` ON `reservations` (`reference`);--> statement-breakpoint
CREATE UNIQUE INDEX `reservations_status_token_hash_unique` ON `reservations` (`status_token_hash`);--> statement-breakpoint
CREATE INDEX `reservations_slot_idx` ON `reservations` (`hub_id`,`date`,`time`);