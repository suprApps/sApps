-- activity_log is append-only: a row can never be changed, and is removed only by a purge
-- (agent deregistered, Hub purged). A purge writes the Hub id to activity_log_purge, deletes,
-- and removes the marker, all in one transaction. Hand-written; drizzle-kit does not manage triggers.
CREATE TRIGGER `activity_log_no_update`
BEFORE UPDATE ON `activity_log`
BEGIN
	SELECT RAISE(ABORT, 'activity_log is append-only: UPDATE is not allowed');
END;
--> statement-breakpoint
CREATE TRIGGER `activity_log_no_delete`
BEFORE DELETE ON `activity_log`
WHEN NOT EXISTS (SELECT 1 FROM `activity_log_purge` WHERE `hub_id` = OLD.`hub_id`)
BEGIN
	SELECT RAISE(ABORT, 'activity_log is append-only: DELETE is allowed only by a purge');
END;
