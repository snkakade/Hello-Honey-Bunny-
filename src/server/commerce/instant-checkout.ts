import { trialDeliveryWindow } from "../../data/trial";
import { guestById, guestPrice, type GuestRequest } from "./guest-checkout";
import { nowSeconds, statement, type CommerceDb } from "./store";

export function releaseUnusedCheckoutStock(db: CommerceDb, now: number) {
  // A Razorpay order may still receive a late payment. Keep its hold until it is reconciled.
  return statement(db, `DELETE FROM checkout_stock_holds WHERE quote_id IN (
    SELECT q.id FROM quotes q WHERE q.expires_at<=? AND NOT EXISTS (SELECT 1 FROM orders o WHERE o.quote_id=q.id)
  )`, now);
}

export async function reserveGuestCheckout(db: CommerceDb, request: GuestRequest) {
  const now = nowSeconds();
  if (request.quote_id || request.declined_at || request.expires_at <= now) return request;

  const price = guestPrice(request);
  if (price.items[0]?.quantity > 1) {
    const migration = await statement(db, "SELECT count(*) AS trigger_count FROM sqlite_master WHERE type='trigger' AND name IN ('reserve_checkout_extra_packs','release_checkout_extra_packs')").first<{trigger_count: number}>();
    if (migration?.trigger_count !== 2) throw new Error("Multiple-pack checkout is unavailable");
  }
  // Legacy quote storage requires a positive delivery column. Collection orders
  // use the milk subtotal for payment, GA4, and customer receipts.
  const storedDeliveryPaise = price.deliveryFeePaise || 1;
  const buyer = `guest-${request.id}`;
  const date = request.method === "delivery" ? trialDeliveryWindow(new Date(now * 1000)).serviceDate
    : new Date((now + 19800) * 1000).toISOString().slice(0, 10);
  const eligible = "id=? AND quote_id IS NULL AND declined_at IS NULL AND expires_at>?";
  try {
    await db.batch([
      releaseUnusedCheckoutStock(db, now),
      statement(db, "INSERT OR IGNORE INTO pricing_versions VALUES (?,?,?)", price.pricingVersion, price.catalogSnapshot, now),
      statement(db, `INSERT OR IGNORE INTO customers (id,verified_contact) SELECT ?,? FROM checkout_requests WHERE ${eligible}`,
        buyer, buyer, request.id, now),
      statement(db, `INSERT INTO quotes (id,customer_id,pin,pricing_version,items,subtotal_paise,delivery_paise,total_paise,expires_at,approved_at)
        SELECT id,?,pin,?,?,?,?,?,?,? FROM checkout_requests WHERE ${eligible}`,
        buyer, price.pricingVersion, JSON.stringify(price.items), price.subtotalPaise, storedDeliveryPaise, price.subtotalPaise + storedDeliveryPaise,
        now + 900, now, request.id, now),
      statement(db, `INSERT INTO checkout_stock_holds (quote_id,product_id)
        SELECT id,product_id FROM checkout_requests WHERE ${eligible}`, request.id, now),
      statement(db, `UPDATE checkout_requests SET quote_id=id,service_date=?
        WHERE ${eligible} AND EXISTS (SELECT 1 FROM checkout_stock_holds h WHERE h.quote_id=checkout_requests.id)`,
        date, request.id, now)
    ]);
  } catch (error) {
    const latest = await guestById(db, request.id);
    if (latest?.quote_id || latest?.declined_at) return latest;
    if (error instanceof Error && error.message.includes("checkout stock unavailable")) return null;
    throw error;
  }
  return (await guestById(db, request.id)) ?? request;
}
