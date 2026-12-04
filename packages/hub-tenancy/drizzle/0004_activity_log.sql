CREATE TABLE `activity_log` (
	`log_id` text PRIMARY KEY NOT NULL,
	`hub_id` text NOT NULL,
	`created_at` integer NOT NULL,
	`iv` blob NOT NULL,
	`ciphertext` blob NOT NULL,
	FOREIGN KEY (`hub_id`) REFERENCES `hubs`(`hub_id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "activity_log_iv_length" CHECK(length("activity_log"."iv") = 12)
);
--> statement-breakpoint
CREATE INDEX `activity_log_hub_time_idx` ON `activity_log` (`hub_id`,`created_at`);--> statement-breakpoint
CREATE TABLE `activity_log_purge` (
	`hub_id` text PRIMARY KEY NOT NULL
);
