CREATE TABLE IF NOT EXISTS fulfilment_work (
 order_id TEXT PRIMARY KEY REFERENCES orders(id),
 owner TEXT,
 claimed_at INTEGER,
 stage TEXT NOT NULL DEFAULT 'WAITING',
 created_at INTEGER NOT NULL DEFAULT (unixepoch()),
 updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
 customer_notified_at INTEGER,
 note TEXT
);

CREATE TABLE IF NOT EXISTS bottle_credits (
 order_id TEXT PRIMARY KEY REFERENCES orders(id),
 bottles INTEGER NOT NULL CHECK(bottles > 0),
 amount_paise INTEGER NOT NULL CHECK(amount_paise > 0),
 recorded_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE TABLE IF NOT EXISTS fulfilment_exceptions (
 reference TEXT PRIMARY KEY,
 kind TEXT NOT NULL,
 created_at INTEGER NOT NULL DEFAULT (unixepoch()),
 state TEXT NOT NULL DEFAULT 'OPEN'
);

CREATE TABLE IF NOT EXISTS operations_alerts (
 id TEXT PRIMARY KEY,
 order_id TEXT NOT NULL REFERENCES orders(id),
 kind TEXT NOT NULL,
 attempts INTEGER NOT NULL DEFAULT 0,
 next_attempt_at INTEGER NOT NULL DEFAULT (unixepoch()),
 sent_at INTEGER
);

CREATE TABLE IF NOT EXISTS dispatch_actions (
 action_id TEXT PRIMARY KEY,
 order_id TEXT NOT NULL REFERENCES orders(id),
 kind TEXT NOT NULL,
 actor TEXT NOT NULL,
 result TEXT NOT NULL,
 created_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE TRIGGER IF NOT EXISTS queue_paid_order AFTER UPDATE OF payment_status ON orders
WHEN NEW.payment_status='CAPTURED' AND OLD.payment_status!='CAPTURED'
BEGIN
 INSERT OR IGNORE INTO fulfilment_work(order_id) VALUES (NEW.id);
 INSERT OR IGNORE INTO operations_alerts(id,order_id,kind) VALUES (NEW.id||':paid',NEW.id,'paid');
 INSERT OR IGNORE INTO fulfilment_exceptions(reference,kind)
 SELECT NEW.id,'Paid order needs stock review' WHERE NEW.fulfilment_status='REQUESTED';
END;

CREATE TRIGGER IF NOT EXISTS queue_order_refund AFTER UPDATE OF payment_status ON orders
WHEN NEW.payment_status IN ('REFUNDED','PARTIALLY_REFUNDED') AND OLD.payment_status!=NEW.payment_status
BEGIN
 INSERT OR IGNORE INTO fulfilment_work(order_id) VALUES (NEW.id);
 INSERT OR IGNORE INTO operations_alerts(id,order_id,kind) VALUES (NEW.id||':'||NEW.payment_status,NEW.id,NEW.payment_status);
 UPDATE orders SET fulfilment_status='CANCELLED'
 WHERE id=NEW.id AND NEW.payment_status='REFUNDED'
 AND fulfilment_status IN ('REQUESTED','AWAITING_PAYMENT','CONFIRMED','AVAILABILITY_CONFIRMED');
 UPDATE fulfilment_work SET updated_at=unixepoch(),
 stage=CASE WHEN NEW.payment_status='REFUNDED' AND stage IN ('WAITING','PACKED','READY') THEN 'STOPPED' ELSE stage END
 WHERE order_id=NEW.id;
END;

INSERT OR IGNORE INTO fulfilment_work(order_id)
SELECT id FROM orders WHERE payment_status='CAPTURED'
AND fulfilment_status IN ('CONFIRMED','REQUESTED','OUT_FOR_DELIVERY');

INSERT OR IGNORE INTO sync_jobs(id,entity_type,entity_id,next_attempt_at)
SELECT 'order:'||order_id,'order',order_id,unixepoch() FROM fulfilment_work;

CREATE TABLE IF NOT EXISTS checkout_messaging_consent (
 request_id TEXT PRIMARY KEY REFERENCES checkout_requests(id),
 accepted_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE TABLE IF NOT EXISTS customer_order_messages (
 id TEXT PRIMARY KEY,
 order_id TEXT NOT NULL REFERENCES orders(id),
 stage TEXT NOT NULL,
 state TEXT NOT NULL DEFAULT 'PENDING',
 attempts INTEGER NOT NULL DEFAULT 0,
 next_attempt_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE TRIGGER IF NOT EXISTS queue_paid_customer_message AFTER UPDATE OF payment_status ON orders
WHEN NEW.payment_status='CAPTURED' AND OLD.payment_status!='CAPTURED'
BEGIN
 INSERT OR IGNORE INTO customer_order_messages(id,order_id,stage)
 SELECT NEW.id||':payment',NEW.id,'payment' FROM checkout_messaging_consent c WHERE c.request_id=NEW.quote_id;
END;

CREATE TRIGGER IF NOT EXISTS queue_customer_progress AFTER UPDATE OF stage ON fulfilment_work
WHEN NEW.stage IN ('READY','DISPATCHED','FAILED') AND OLD.stage!=NEW.stage
BEGIN
 INSERT OR IGNORE INTO customer_order_messages(id,order_id,stage)
 SELECT NEW.order_id||':'||NEW.stage,NEW.order_id,NEW.stage
 FROM orders o JOIN checkout_messaging_consent c ON c.request_id=o.quote_id WHERE o.id=NEW.order_id;
END;

CREATE TRIGGER IF NOT EXISTS queue_refunded_customer_message AFTER UPDATE OF payment_status ON orders
WHEN NEW.payment_status IN ('REFUNDED','PARTIALLY_REFUNDED') AND OLD.payment_status!=NEW.payment_status
BEGIN
 INSERT OR IGNORE INTO customer_order_messages(id,order_id,stage)
 SELECT NEW.id||':'||NEW.payment_status,NEW.id,NEW.payment_status
 FROM checkout_messaging_consent c WHERE c.request_id=NEW.quote_id;
END;

CREATE TABLE IF NOT EXISTS manual_milk_allocations (
 reference TEXT PRIMARY KEY,
 channel TEXT NOT NULL,
 product_id TEXT NOT NULL REFERENCES checkout_stock(product_id),
 quantity INTEGER NOT NULL CHECK(quantity BETWEEN 1 AND 24),
 owner TEXT NOT NULL,
 created_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE TRIGGER IF NOT EXISTS allocate_manual_milk BEFORE INSERT ON manual_milk_allocations
WHEN NOT EXISTS(SELECT 1 FROM manual_milk_allocations WHERE reference=NEW.reference)
BEGIN
 UPDATE checkout_stock SET available=available-NEW.quantity
 WHERE product_id=NEW.product_id AND available>=NEW.quantity;
 SELECT CASE WHEN changes()=0 THEN RAISE(ABORT,'checkout stock unavailable') END;
END;
