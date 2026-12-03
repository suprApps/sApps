-- shipment_events is an append-only chain-of-custody log: existing rows can never
-- be changed or removed through SQL. Hand-written; drizzle-kit does not manage triggers.
CREATE TRIGGER `shipment_events_no_update`
BEFORE UPDATE ON `shipment_events`
BEGIN
	SELECT RAISE(ABORT, 'shipment_events is append-only: UPDATE is not allowed');
END;
--> statement-breakpoint
CREATE TRIGGER `shipment_events_no_delete`
BEFORE DELETE ON `shipment_events`
BEGIN
	SELECT RAISE(ABORT, 'shipment_events is append-only: DELETE is not allowed');
END;
