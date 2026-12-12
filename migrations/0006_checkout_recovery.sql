CREATE TABLE released_checkout_holds (
  quote_id TEXT PRIMARY KEY REFERENCES quotes(id),
  product_id TEXT NOT NULL REFERENCES checkout_stock(product_id),
  released_at INTEGER NOT NULL
);

CREATE TABLE checkout_attribution (
  checkout_id TEXT PRIMARY KEY,
  client_id TEXT NOT NULL,
  session_id INTEGER,
  ad_user_data INTEGER NOT NULL CHECK(ad_user_data IN (0,1)),
  ad_personalization INTEGER NOT NULL CHECK(ad_personalization IN (0,1)),
  created_at INTEGER NOT NULL
);

CREATE TABLE checkout_conversion_delivery (
  transaction_id TEXT PRIMARY KEY,
  lease_until INTEGER NOT NULL,
  delivered_at INTEGER
);

CREATE TABLE checkout_recovery_checks (
  order_id TEXT PRIMARY KEY REFERENCES orders(id),
  next_check_at INTEGER NOT NULL
);
