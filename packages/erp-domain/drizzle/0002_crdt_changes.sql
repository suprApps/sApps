CREATE TABLE `crdt_changes` (
	`seq` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`doc_id` text NOT NULL,
	`hash` text NOT NULL,
	`change` blob NOT NULL,
	`origin` text NOT NULL,
	`status` text NOT NULL,
	`created_at` text NOT NULL,
	`sent_at` text,
	CONSTRAINT "crdt_changes_origin_valid" CHECK("crdt_changes"."origin" in ('local','remote')),
	CONSTRAINT "crdt_changes_status_valid" CHECK("crdt_changes"."status" in ('pending','sent','applied'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `crdt_changes_hash_unique` ON `crdt_changes` (`hash`);--> statement-breakpoint
CREATE INDEX `crdt_changes_doc_idx` ON `crdt_changes` (`doc_id`,`seq`);--> statement-breakpoint
CREATE INDEX `crdt_changes_status_idx` ON `crdt_changes` (`status`,`seq`);