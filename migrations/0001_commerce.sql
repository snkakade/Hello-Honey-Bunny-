PRAGMA foreign_keys = ON;
CREATE TABLE customers (id TEXT PRIMARY KEY, verified_contact TEXT NOT NULL UNIQUE, access_hash TEXT UNIQUE);
CREATE TABLE routes (id TEXT PRIMARY KEY, name TEXT NOT NULL, active INTEGER NOT NULL CHECK(active IN (0,1)));
CREATE TABLE customer_addresses (id TEXT PRIMARY KEY, customer_id TEXT NOT NULL REFERENCES customers(id), pin TEXT NOT NULL, address TEXT NOT NULL, route_id TEXT REFERENCES routes(id));
CREATE TABLE products (id TEXT PRIMARY KEY, pack_ml INTEGER NOT NULL CHECK(pack_ml IN (500,1000)), active INTEGER NOT NULL CHECK(active IN (0,1)));
INSERT INTO products VALUES ('MILK-500',500,1),('MILK-1L',1000,1);
CREATE TABLE pricing_versions (id TEXT PRIMARY KEY, snapshot TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE delivery_rates (version_id TEXT REFERENCES pricing_versions(id), pin TEXT NOT NULL, fee_paise INTEGER NOT NULL CHECK(fee_paise>0), PRIMARY KEY(version_id,pin));
CREATE TABLE serviceability (address_id TEXT REFERENCES customer_addresses(id), frequency TEXT NOT NULL CHECK(frequency IN ('daily','alternate_days')), approved INTEGER NOT NULL CHECK(approved IN (0,1)), PRIMARY KEY(address_id,frequency));
CREATE TABLE inventory_batches (id TEXT PRIMARY KEY, product_id TEXT NOT NULL REFERENCES products(id), available INTEGER NOT NULL CHECK(available>=0), reserved INTEGER NOT NULL DEFAULT 0 CHECK(reserved>=0 AND reserved<=available), usable_until INTEGER NOT NULL);
CREATE TABLE delivery_runs (id TEXT PRIMARY KEY, route_id TEXT NOT NULL REFERENCES routes(id), service_date TEXT NOT NULL, capacity INTEGER NOT NULL CHECK(capacity>=0), reserved INTEGER NOT NULL DEFAULT 0 CHECK(reserved>=0 AND reserved<=capacity), UNIQUE(route_id,service_date));
CREATE TABLE quotes (
 id TEXT PRIMARY KEY, customer_id TEXT NOT NULL REFERENCES customers(id), address_id TEXT REFERENCES customer_addresses(id),
 pin TEXT NOT NULL, pricing_version TEXT NOT NULL REFERENCES pricing_versions(id), items TEXT NOT NULL,
 subtotal_paise INTEGER NOT NULL CHECK(subtotal_paise>0), delivery_paise INTEGER NOT NULL CHECK(delivery_paise>0),
 total_paise INTEGER NOT NULL CHECK(total_paise=subtotal_paise+delivery_paise),
 expires_at INTEGER NOT NULL, approved_at INTEGER, run_id TEXT REFERENCES delivery_runs(id)
);
CREATE TABLE reservations (quote_id TEXT REFERENCES quotes(id), batch_id TEXT REFERENCES inventory_batches(id), quantity INTEGER NOT NULL CHECK(quantity>0), PRIMARY KEY(quote_id,batch_id));
CREATE TABLE orders (
 id TEXT PRIMARY KEY, quote_id TEXT NOT NULL UNIQUE REFERENCES quotes(id), customer_id TEXT NOT NULL REFERENCES customers(id),
 provider_order_id TEXT UNIQUE, total_paise INTEGER NOT NULL CHECK(total_paise>0),
 payment_status TEXT NOT NULL DEFAULT 'UNPAID' CHECK(payment_status IN ('UNPAID','PROCESSING','AUTHORIZED','CAPTURED','FAILED','PARTIALLY_REFUNDED','REFUNDED')),
 fulfilment_status TEXT NOT NULL DEFAULT 'AVAILABILITY_CONFIRMED' CHECK(fulfilment_status IN ('REQUESTED','AVAILABILITY_CONFIRMED','AWAITING_PAYMENT','CONFIRMED','OUT_FOR_DELIVERY','DELIVERED','FAILED_DELIVERY','CANCELLED'))
);
CREATE TABLE order_items (order_id TEXT REFERENCES orders(id), product_id TEXT REFERENCES products(id), quantity INTEGER NOT NULL CHECK(quantity>0), unit_paise INTEGER NOT NULL CHECK(unit_paise>0), PRIMARY KEY(order_id,product_id));
CREATE TABLE subscription_plans (id TEXT PRIMARY KEY, product_id TEXT NOT NULL REFERENCES products(id), frequency TEXT NOT NULL, total_paise INTEGER NOT NULL CHECK(total_paise>0), provider_plan_id TEXT UNIQUE, active INTEGER NOT NULL DEFAULT 0 CHECK(active IN (0,1)));
CREATE TABLE subscriptions (id TEXT PRIMARY KEY, customer_id TEXT NOT NULL REFERENCES customers(id), address_id TEXT NOT NULL REFERENCES customer_addresses(id), plan_id TEXT NOT NULL REFERENCES subscription_plans(id), provider_subscription_id TEXT UNIQUE, mandate_status TEXT NOT NULL, agreed_paise INTEGER NOT NULL CHECK(agreed_paise>0));
CREATE TABLE payments (id TEXT PRIMARY KEY, order_id TEXT REFERENCES orders(id), subscription_id TEXT REFERENCES subscriptions(id), amount_paise INTEGER NOT NULL CHECK(amount_paise>0), captured_at INTEGER NOT NULL, CHECK((order_id IS NULL) <> (subscription_id IS NULL)));
CREATE TABLE subscription_cycles (id TEXT PRIMARY KEY, subscription_id TEXT NOT NULL REFERENCES subscriptions(id), provider_payment_id TEXT NOT NULL UNIQUE REFERENCES payments(id), start_date TEXT NOT NULL, end_date TEXT NOT NULL, UNIQUE(subscription_id,start_date));
CREATE TABLE scheduled_deliveries (cycle_id TEXT REFERENCES subscription_cycles(id), service_date TEXT NOT NULL, run_id TEXT REFERENCES delivery_runs(id), status TEXT NOT NULL DEFAULT 'PLANNED', PRIMARY KEY(cycle_id,service_date));
CREATE TABLE subscription_requests (id TEXT PRIMARY KEY, subscription_id TEXT NOT NULL REFERENCES subscriptions(id), kind TEXT NOT NULL CHECK(kind IN ('PAUSE','CANCEL')), status TEXT NOT NULL DEFAULT 'PENDING', created_at INTEGER NOT NULL);
CREATE UNIQUE INDEX open_subscription_request ON subscription_requests(subscription_id,kind) WHERE status='PENDING';
CREATE TABLE refunds (id TEXT PRIMARY KEY, payment_id TEXT NOT NULL REFERENCES payments(id), amount_paise INTEGER NOT NULL CHECK(amount_paise>0), status TEXT NOT NULL);
CREATE TABLE settlements (id TEXT PRIMARY KEY, amount_paise INTEGER NOT NULL, fee_paise INTEGER NOT NULL, posted_at INTEGER);
CREATE TABLE webhook_events (id TEXT PRIMARY KEY, event_type TEXT NOT NULL, processed_at INTEGER NOT NULL);
CREATE TABLE sync_jobs (id TEXT PRIMARY KEY, entity_type TEXT NOT NULL, entity_id TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'PENDING', attempts INTEGER NOT NULL DEFAULT 0, next_attempt_at INTEGER NOT NULL);
CREATE TABLE audit_log (id TEXT PRIMARY KEY, actor TEXT NOT NULL, action TEXT NOT NULL, target_id TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE INDEX quotes_customer ON quotes(customer_id);
CREATE INDEX orders_customer ON orders(customer_id);
CREATE INDEX subscriptions_customer ON subscriptions(customer_id);
CREATE INDEX sync_jobs_pending ON sync_jobs(status,next_attempt_at);

CREATE TRIGGER reserve_batch_before_insert BEFORE INSERT ON reservations BEGIN
 UPDATE inventory_batches SET reserved=reserved+NEW.quantity
 WHERE id=NEW.batch_id AND available-reserved>=NEW.quantity AND usable_until>unixepoch();
 SELECT CASE WHEN changes()=0 THEN RAISE(ABORT,'inventory unavailable') END;
END;
CREATE TRIGGER reserve_run_before_approval BEFORE UPDATE OF approved_at ON quotes
WHEN OLD.approved_at IS NULL AND NEW.approved_at IS NOT NULL BEGIN
 UPDATE delivery_runs SET reserved=reserved+1
 WHERE id=NEW.run_id AND reserved<capacity AND service_date>=date('now','+330 minutes')
 AND EXISTS (SELECT 1 FROM customer_addresses a JOIN routes r ON r.id=a.route_id
 WHERE a.id=NEW.address_id AND a.customer_id=NEW.customer_id AND a.pin=NEW.pin AND r.id=delivery_runs.route_id AND r.active=1);
 SELECT CASE WHEN changes()=0 THEN RAISE(ABORT,'delivery capacity unavailable') END;
END;

CREATE TABLE subscription_approvals (
 subscription_id TEXT PRIMARY KEY REFERENCES subscriptions(id), start_at INTEGER NOT NULL,
 cycle_count INTEGER NOT NULL CHECK(cycle_count>0), terms_version TEXT NOT NULL, accepted_at INTEGER NOT NULL,
 approved_at INTEGER NOT NULL, capacity_reviewed INTEGER NOT NULL CHECK(capacity_reviewed IN (0,1))
);

CREATE TABLE sheets_rows (
 row_number INTEGER PRIMARY KEY AUTOINCREMENT,
 entity_type TEXT NOT NULL, entity_id TEXT NOT NULL, UNIQUE(entity_type,entity_id)
);

CREATE TABLE purchase_measurement (order_id TEXT PRIMARY KEY REFERENCES orders(id), recorded_at INTEGER NOT NULL);

CREATE TRIGGER release_batch_after_delete AFTER DELETE ON reservations BEGIN
 UPDATE inventory_batches SET reserved=reserved-OLD.quantity WHERE id=OLD.batch_id;
END;
CREATE TRIGGER release_run_after_quote_release AFTER UPDATE OF approved_at ON quotes
WHEN OLD.approved_at IS NOT NULL AND NEW.approved_at IS NULL BEGIN
 UPDATE delivery_runs SET reserved=reserved-1 WHERE id=OLD.run_id;
END;

CREATE TABLE commerce_rate_limits (
 bucket_key TEXT NOT NULL, minute INTEGER NOT NULL, requests INTEGER NOT NULL CHECK(requests>0),
 PRIMARY KEY(bucket_key,minute)
);
CREATE INDEX commerce_rate_limits_minute ON commerce_rate_limits(minute);
