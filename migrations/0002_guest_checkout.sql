CREATE TABLE checkout_requests (
 id TEXT PRIMARY KEY,
 access_hash TEXT NOT NULL UNIQUE,
 pin TEXT NOT NULL,
 product_id TEXT NOT NULL REFERENCES products(id),
 method TEXT NOT NULL CHECK(method IN ('delivery','pickup','courier')),
 phone TEXT NOT NULL,
 address TEXT,
 snapshot TEXT NOT NULL,
 expires_at INTEGER NOT NULL,
 quote_id TEXT UNIQUE REFERENCES quotes(id),
 declined_at INTEGER,
 handover_at INTEGER,
 service_date TEXT,
 CHECK ((method='delivery' AND address IS NOT NULL) OR (method<>'delivery' AND address IS NULL))
);
CREATE INDEX checkout_requests_expiry ON checkout_requests(expires_at);

CREATE TRIGGER guest_stock_through_handover BEFORE UPDATE OF approved_at ON quotes
WHEN OLD.approved_at IS NULL AND NEW.approved_at IS NOT NULL
AND EXISTS (
 SELECT 1 FROM checkout_requests q JOIN reservations r ON r.quote_id=q.quote_id JOIN inventory_batches b ON b.id=r.batch_id
 WHERE q.quote_id=NEW.id AND b.usable_until<=q.handover_at
)
BEGIN
 SELECT RAISE(ABORT,'inventory expires before handover');
END;
