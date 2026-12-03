CREATE TABLE `bom_documents` (
	`bom_id` text PRIMARY KEY NOT NULL,
	`hub_id` text NOT NULL,
	`name` text NOT NULL,
	`variant` text NOT NULL,
	`version` integer NOT NULL,
	`created_at` text NOT NULL,
	CONSTRAINT "bom_documents_variant_valid" CHECK("bom_documents"."variant" in ('Standard','Recipe','JobCard')),
	CONSTRAINT "bom_documents_version_positive" CHECK("bom_documents"."version" > 0)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `bom_documents_hub_name_version_uq` ON `bom_documents` (`hub_id`,`name`,`version`);--> statement-breakpoint
CREATE TABLE `bom_nodes` (
	`node_id` text PRIMARY KEY NOT NULL,
	`bom_id` text NOT NULL,
	`parent_node_id` text,
	`position` integer NOT NULL,
	`depth` integer NOT NULL,
	`component_id` text NOT NULL,
	`quantity` real NOT NULL,
	`unit` text NOT NULL,
	`unit_cost` real,
	`portion_count` real,
	`labour_minutes` real,
	FOREIGN KEY (`bom_id`) REFERENCES `bom_documents`(`bom_id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`parent_node_id`) REFERENCES `bom_nodes`(`node_id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "bom_nodes_depth_valid" CHECK("bom_nodes"."depth" between 1 and 10),
	CONSTRAINT "bom_nodes_quantity_positive" CHECK("bom_nodes"."quantity" > 0),
	CONSTRAINT "bom_nodes_unit_cost_valid" CHECK("bom_nodes"."unit_cost" is null or "bom_nodes"."unit_cost" >= 0),
	CONSTRAINT "bom_nodes_portion_valid" CHECK("bom_nodes"."portion_count" is null or "bom_nodes"."portion_count" > 0),
	CONSTRAINT "bom_nodes_labour_valid" CHECK("bom_nodes"."labour_minutes" is null or "bom_nodes"."labour_minutes" >= 0)
);
--> statement-breakpoint
CREATE INDEX `bom_nodes_bom_idx` ON `bom_nodes` (`bom_id`);--> statement-breakpoint
CREATE INDEX `bom_nodes_parent_idx` ON `bom_nodes` (`parent_node_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `bom_nodes_one_root_uq` ON `bom_nodes` (`bom_id`) WHERE "bom_nodes"."parent_node_id" is null;--> statement-breakpoint
CREATE UNIQUE INDEX `bom_nodes_sibling_position_uq` ON `bom_nodes` (`bom_id`,`parent_node_id`,`position`);--> statement-breakpoint
CREATE TABLE `substitution_rules` (
	`id` text PRIMARY KEY NOT NULL,
	`node_id` text NOT NULL,
	`substitute_component_id` text NOT NULL,
	`priority` integer NOT NULL,
	`condition` text,
	FOREIGN KEY (`node_id`) REFERENCES `bom_nodes`(`node_id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "substitution_rules_priority_valid" CHECK("substitution_rules"."priority" >= 0)
);
--> statement-breakpoint
CREATE INDEX `substitution_rules_node_idx` ON `substitution_rules` (`node_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `substitution_rules_node_priority_uq` ON `substitution_rules` (`node_id`,`priority`);