-- The original triggers reserve and release the first pack for each hold.
CREATE TRIGGER IF NOT EXISTS reserve_checkout_extra_packs BEFORE INSERT ON checkout_stock_holds
WHEN COALESCE((SELECT json_extract(items,'$[0].quantity') FROM quotes WHERE id=NEW.quote_id),1)>1
BEGIN
 UPDATE checkout_stock
 SET available=available+1-(SELECT json_extract(items,'$[0].quantity') FROM quotes WHERE id=NEW.quote_id)
 WHERE product_id=NEW.product_id
   AND available>=(SELECT json_extract(items,'$[0].quantity') FROM quotes WHERE id=NEW.quote_id)-1;
 SELECT CASE WHEN changes()=0 THEN RAISE(ABORT,'checkout stock unavailable') END;
END;

CREATE TRIGGER IF NOT EXISTS release_checkout_extra_packs AFTER DELETE ON checkout_stock_holds
WHEN COALESCE((SELECT json_extract(items,'$[0].quantity') FROM quotes WHERE id=OLD.quote_id),1)>1
BEGIN
 UPDATE checkout_stock
 SET available=available-1+(SELECT json_extract(items,'$[0].quantity') FROM quotes WHERE id=OLD.quote_id)
 WHERE product_id=OLD.product_id;
END;
