ALTER TABLE subscription_checkouts ADD COLUMN delivery_fee_paise INTEGER CHECK(delivery_fee_paise >= 0);
