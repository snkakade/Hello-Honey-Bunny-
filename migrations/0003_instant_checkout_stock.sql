CREATE TABLE checkout_stock (
 product_id TEXT PRIMARY KEY REFERENCES products(id),
 available INTEGER NOT NULL CHECK(available >= 0)
);

CREATE TABLE checkout_stock_holds (
 quote_id TEXT PRIMARY KEY REFERENCES quotes(id),
 product_id TEXT NOT NULL REFERENCES checkout_stock(product_id)
);

CREATE INDEX checkout_stock_holds_product ON checkout_stock_holds(product_id);

CREATE TRIGGER reserve_checkout_stock BEFORE INSERT ON checkout_stock_holds
BEGIN
 UPDATE checkout_stock SET available=available-1 WHERE product_id=NEW.product_id AND available>0;
 SELECT CASE WHEN changes()=0 THEN RAISE(ABORT,'checkout stock unavailable') END;
END;

CREATE TRIGGER release_checkout_stock AFTER DELETE ON checkout_stock_holds
BEGIN
 UPDATE checkout_stock SET available=available+1 WHERE product_id=OLD.product_id;
END;
