CREATE TABLE `agent_config` (
	`hub_id` text PRIMARY KEY NOT NULL,
	`endpoint_url` text NOT NULL,
	`key_ref` text,
	`telemetry_enabled` integer DEFAULT false NOT NULL,
	`status` text NOT NULL,
	`registered_at` text,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`hub_id`) REFERENCES `hubs`(`hub_id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`key_ref`) REFERENCES `agent_secrets`(`ref`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "agent_config_status_valid" CHECK("agent_config"."status" in ('registered','validation-failed')),
	CONSTRAINT "agent_config_key_matches_status" CHECK(("agent_config"."status" = 'registered') = ("agent_config"."key_ref" is not null)),
	CONSTRAINT "agent_config_https_only" CHECK("agent_config"."endpoint_url" like 'https://%')
);
--> statement-breakpoint
CREATE TABLE `agent_secrets` (
	`ref` text PRIMARY KEY NOT NULL,
	`hub_id` text NOT NULL,
	`iv` blob NOT NULL,
	`ciphertext` blob NOT NULL,
	`created_at` text NOT NULL,
	FOREIGN KEY (`hub_id`) REFERENCES `hubs`(`hub_id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "agent_secrets_iv_length" CHECK(length("agent_secrets"."iv") = 12)
);
--> statement-breakpoint
CREATE INDEX `agent_secrets_hub_idx` ON `agent_secrets` (`hub_id`);