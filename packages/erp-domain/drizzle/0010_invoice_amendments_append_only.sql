-- invoice_amendments is an audit log: rows can never be changed or removed through SQL.
-- Hand-written; drizzle-kit does not manage triggers.
CREATE TRIGGER `invoice_amendments_no_update`
BEFORE UPDATE ON `invoice_amendments`
BEGIN
	SELECT RAISE(ABORT, 'invoice_amendments is append-only: UPDATE is not allowed');
END;
--> statement-breakpoint
CREATE TRIGGER `invoice_amendments_no_delete`
BEFORE DELETE ON `invoice_amendments`
BEGIN
	SELECT RAISE(ABORT, 'invoice_amendments is append-only: DELETE is not allowed');
END;
