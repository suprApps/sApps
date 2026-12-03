-- billing_events is the Hub's billing record: past rows can never be changed or removed
-- through SQL. Corrections are new rows. Hand-written; drizzle-kit does not manage triggers.
CREATE TRIGGER `billing_events_no_update`
BEFORE UPDATE ON `billing_events`
BEGIN
	SELECT RAISE(ABORT, 'billing_events is append-only: UPDATE is not allowed');
END;
--> statement-breakpoint
CREATE TRIGGER `billing_events_no_delete`
BEFORE DELETE ON `billing_events`
BEGIN
	SELECT RAISE(ABORT, 'billing_events is append-only: DELETE is not allowed');
END;
