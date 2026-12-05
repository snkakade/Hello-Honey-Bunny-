CREATE TABLE subscription_checkouts (
  subscription_id TEXT PRIMARY KEY REFERENCES subscriptions(id),
  contact_phone TEXT NOT NULL,
  cycle_count INTEGER NOT NULL CHECK(cycle_count>0),
  accepted_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
