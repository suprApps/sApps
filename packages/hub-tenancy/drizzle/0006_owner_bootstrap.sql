PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_hub_users` (
	`did` text PRIMARY KEY NOT NULL,
	`hub_id` text NOT NULL,
	`name` text NOT NULL,
	`role` text NOT NULL,
	`status` text DEFAULT 'active' NOT NULL,
	`bootstrap` integer DEFAULT false NOT NULL,
	`added_at` text NOT NULL,
	`deactivated_at` text,
	FOREIGN KEY (`hub_id`) REFERENCES `hubs`(`hub_id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "hub_users_bootstrap_is_owner" CHECK("__new_hub_users"."bootstrap" = 0 or "__new_hub_users"."role" = 'owner'),
	CONSTRAINT "hub_users_role_valid" CHECK("__new_hub_users"."role" in ('owner','admin','staff')),
	CONSTRAINT "hub_users_status_valid" CHECK("__new_hub_users"."status" in ('active','deactivated')),
	CONSTRAINT "hub_users_deactivated_at_consistent" CHECK(("__new_hub_users"."status" = 'deactivated') = ("__new_hub_users"."deactivated_at" is not null))
);
--> statement-breakpoint
INSERT INTO `__new_hub_users`("did", "hub_id", "name", "role", "status", "bootstrap", "added_at", "deactivated_at") SELECT "did", "hub_id", "name", "role", "status", "bootstrap", "added_at", "deactivated_at" FROM `hub_users`;--> statement-breakpoint
DROP TABLE `hub_users`;--> statement-breakpoint
ALTER TABLE `__new_hub_users` RENAME TO `hub_users`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE INDEX `hub_users_hub_idx` ON `hub_users` (`hub_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `hub_users_one_bootstrap_uq` ON `hub_users` (`hub_id`) WHERE "hub_users"."bootstrap" = 1;