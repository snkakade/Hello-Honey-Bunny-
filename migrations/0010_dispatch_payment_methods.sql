CREATE TABLE IF NOT EXISTS payment_methods (
 payment_id TEXT PRIMARY KEY REFERENCES payments(id),
 method TEXT NOT NULL CHECK(method IN ('upi','card','netbanking','wallet','emi','paylater','cardless_emi'))
);
