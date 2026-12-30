import { subscriptionDeliveryPaise } from "../../data/deliveryPricing";
import { subscriptionFrequencies } from "../../data/trial";
import { guestCouponLabel } from "./guest-checkout";
import { nowSeconds, statement, type CommerceDb } from "./store";

export type CheckoutMeasurementEnv = { GA4_MEASUREMENT_ID?: string; GA4_MEASUREMENT_PROTOCOL_SECRET?: string };
type Conversion = { id: string; checkout_id: string; kind: "order" | "subscription"; captured_at: number };
type Identity = { client_id: string; session_id: number | null; ad_user_data: number; ad_personalization: number };

function measurementConfig(env: CheckoutMeasurementEnv) {
  const id = env.GA4_MEASUREMENT_ID;
  const secret = env.GA4_MEASUREMENT_PROTOCOL_SECRET;
  return id && /^G-[A-Z0-9]+$/.test(id) && secret ? { id, secret } : null;
}

export async function storeCheckoutAttribution(db: CommerceDb, env: CheckoutMeasurementEnv, id: string, value: unknown) {
  if (!measurementConfig(env) || !value || typeof value !== "object") return;
  const identity = value as Record<string, unknown>;
  if (typeof identity.clientId !== "string" || !/^\d{1,20}\.\d{1,20}$/.test(identity.clientId)) return;
  const session = identity.sessionId;
  await statement(db, `INSERT OR IGNORE INTO checkout_attribution
    (checkout_id,client_id,session_id,ad_user_data,ad_personalization,created_at) VALUES (?,?,?,?,?,?)`,
  id, identity.clientId, typeof session === "number" && Number.isSafeInteger(session) && session > 0 ? session : null,
  identity.advertising === true ? 1 : 0, identity.advertising === true && identity.personalization === true ? 1 : 0, nowSeconds()).run();
}

export async function hasServerMeasurement(db: CommerceDb, env: CheckoutMeasurementEnv, id: string) {
  return !!measurementConfig(env) && !!await statement(db, "SELECT 1 FROM checkout_attribution WHERE checkout_id=?", id).first();
}

const itemLabel = (id: string) => id === "MILK-500" ? "500 ml" : "1 litre";
export async function subscriptionPurchase(db: CommerceDb, id: string) {
  const sub = await statement(db, `SELECT s.agreed_paise,p.product_id,p.frequency,c.delivery_fee_paise,
      s.provider_subscription_id,cycle.provider_payment_id,payment.amount_paise
    FROM subscriptions s JOIN subscription_plans p ON p.id=s.plan_id
    JOIN subscription_cycles cycle ON cycle.subscription_id=s.id
    JOIN payments payment ON payment.id=cycle.provider_payment_id
    LEFT JOIN subscription_checkouts c ON c.subscription_id=s.id
    WHERE s.id=? ORDER BY cycle.start_date LIMIT 1`, id)
    .first<{ agreed_paise: number; product_id: string; frequency: string; delivery_fee_paise: number | null;
      provider_subscription_id: string | null; provider_payment_id: string; amount_paise: number }>();
  const quantity = subscriptionFrequencies.find(schedule => schedule.id === sub?.frequency)?.deliveries;
  if (!sub || !quantity) return;
  const shippingPaise = sub.delivery_fee_paise ?? quantity * subscriptionDeliveryPaise;
  const value = (sub.agreed_paise - shippingPaise) / 100;
  return { transaction_id: `sub-${id}`, currency: "INR", value, amount_paid: sub.amount_paise / 100,
    shipping: shippingPaise / 100, form_type: "subscription",
    subscription_frequency: sub.frequency, shipping_tier: "delivery",
    razorpay_subscription_id: sub.provider_subscription_id ?? undefined, razorpay_payment_id: sub.provider_payment_id,
    items: [{ item_id: sub.product_id, item_name: "Fresh Goat Milk", item_variant: itemLabel(sub.product_id), quantity, price: value / quantity }] };
}

// Browser confirmation and server recovery use the same transaction claim.
async function claimBrowserConversion(db: CommerceDb, transactionId: string, confirmInBrowser: boolean) {
  const now = nowSeconds();
  const claim = await statement(db, `INSERT INTO checkout_conversion_delivery (transaction_id,lease_until,delivered_at)
    SELECT ?,?,? WHERE NOT EXISTS (SELECT 1 FROM purchase_measurement WHERE order_id=?)
    ON CONFLICT(transaction_id) DO UPDATE SET lease_until=excluded.lease_until, delivered_at=excluded.delivered_at
    WHERE checkout_conversion_delivery.delivered_at IS NULL AND checkout_conversion_delivery.lease_until<=?`,
  transactionId, confirmInBrowser ? now + 60 : 0, confirmInBrowser ? null : now, transactionId, now).run();
  return claim.meta.changes === 1;
}

export async function acknowledgeBrowserPurchase(db: CommerceDb, transactionId: string) {
  await statement(db, `UPDATE checkout_conversion_delivery SET delivered_at=?
    WHERE transaction_id=? AND delivered_at IS NULL AND lease_until>?`, nowSeconds(), transactionId, nowSeconds()).run();
}

export async function claimSubscriptionBrowserPurchase(db: CommerceDb, id: string, confirmInBrowser = false) {
  const purchase = await subscriptionPurchase(db, id);
  if (!purchase) return;
  if (await claimBrowserConversion(db, purchase.transaction_id, confirmInBrowser)) return purchase;
}

async function orderPurchase(db: CommerceDb, id: string) {
  const data = await statement(db, `SELECT p.amount_paise,COALESCE(c.method,'delivery') AS method,
      o.provider_order_id,p.id AS provider_payment_id,pm.method AS payment_method,
      json_extract(c.snapshot,'$.discountPaise') AS discount_paise, json_extract(c.snapshot,'$.couponCode') AS coupon_code
    FROM orders o JOIN payments p ON p.order_id=o.id
    LEFT JOIN checkout_requests c ON c.quote_id=o.quote_id
    LEFT JOIN payment_methods pm ON pm.payment_id=p.id
    WHERE o.id=? AND o.payment_status='CAPTURED' AND o.fulfilment_status!='REQUESTED'
    ORDER BY p.captured_at,p.id LIMIT 1`, id)
    .first<{ amount_paise: number; method: string; provider_order_id: string | null; provider_payment_id: string;
      payment_method: string | null; discount_paise: number | null; coupon_code: string | null }>();
  if (!data) return;
  const { results } = await statement(db, "SELECT product_id,quantity,unit_paise FROM order_items WHERE order_id=?", id)
    .all<{ product_id: string; quantity: number; unit_paise: number }>();
  if (!results.length) return;
  const subtotalPaise = results.reduce((sum, item) => sum + item.quantity * item.unit_paise, 0);
  return { transaction_id: id, currency: "INR", value: subtotalPaise / 100, amount_paid: data.amount_paise / 100,
    coupon: (data.discount_paise ?? 0) > 0 ? data.coupon_code ?? guestCouponLabel : undefined,
    shipping: (data.amount_paise - subtotalPaise) / 100, payment_type: data.payment_method ?? undefined,
    shipping_tier: data.method, form_type: "one_off",
    razorpay_order_id: data.provider_order_id ?? undefined, razorpay_payment_id: data.provider_payment_id,
    items: results.map(item => ({ item_id: item.product_id, item_name: "Fresh Goat Milk", item_variant: itemLabel(item.product_id), quantity: item.quantity, price: item.unit_paise / 100 })) };
}

export async function claimOrderBrowserPurchase(db: CommerceDb, id: string, confirmInBrowser = false) {
  const purchase = await orderPurchase(db, id);
  if (!purchase) return;
  if (await claimBrowserConversion(db, purchase.transaction_id, confirmInBrowser)) return purchase;
}

export async function deliverCheckoutConversions(db: CommerceDb, env: CheckoutMeasurementEnv, confirmationGraceSeconds = 0) {
  const config = measurementConfig(env);
  if (!config) return { configured: false, delivered: 0 };
  const now = nowSeconds();
  const recent = now - 70 * 3600;
  const { results } = await statement(db, `WITH conversions AS (
      SELECT o.id, o.quote_id AS checkout_id, 'order' AS kind, MIN(p.captured_at) AS captured_at
      FROM orders o JOIN payments p ON p.order_id=o.id JOIN checkout_attribution a ON a.checkout_id=o.quote_id
      WHERE o.payment_status='CAPTURED' AND o.fulfilment_status!='REQUESTED'
        AND NOT EXISTS (SELECT 1 FROM purchase_measurement WHERE order_id=o.id)
      GROUP BY o.id
      UNION ALL
      SELECT s.id, s.id, 'subscription', p.captured_at
      FROM subscriptions s JOIN checkout_attribution a ON a.checkout_id=s.id
      JOIN subscription_cycles c ON c.subscription_id=s.id JOIN payments p ON p.id=c.provider_payment_id
      WHERE c.start_date=(SELECT MIN(start_date) FROM subscription_cycles WHERE subscription_id=s.id)
      AND NOT EXISTS (SELECT 1 FROM refunds WHERE payment_id=p.id AND status='processed')
    )
    SELECT c.* FROM conversions c
    LEFT JOIN checkout_conversion_delivery d ON d.transaction_id=CASE WHEN c.kind='subscription' THEN 'sub-'||c.id ELSE c.id END
    WHERE c.captured_at BETWEEN ? AND ? AND d.delivered_at IS NULL AND COALESCE(d.lease_until,0)<=?
    ORDER BY c.captured_at LIMIT 20`, recent, now - confirmationGraceSeconds, now).all<Conversion>();
  let delivered = 0;
  for (const row of results) {
    const identity = await statement(db, "SELECT * FROM checkout_attribution WHERE checkout_id=?", row.checkout_id).first<Identity>();
    const purchase = row.kind === "order" ? await orderPurchase(db, row.id) : await subscriptionPurchase(db, row.id);
    if (!identity || !purchase) continue;
    const claim = await statement(db, `INSERT INTO checkout_conversion_delivery VALUES (?,?,NULL)
      ON CONFLICT(transaction_id) DO UPDATE SET lease_until=excluded.lease_until
      WHERE delivered_at IS NULL AND lease_until<=?`, purchase.transaction_id, now + 300, now).run();
    if (claim.meta.changes !== 1) continue;
    const query = new URLSearchParams({ measurement_id: config.id, api_secret: config.secret });
    try {
      const response = await fetch(`https://www.google-analytics.com/mp/collect?${query}`, {
        method: "POST", headers: { "Content-Type": "application/json" }, signal: AbortSignal.timeout(5000),
        body: JSON.stringify({
          client_id: identity.client_id,
          timestamp_micros: row.captured_at * 1000000,
          consent: {
            ad_user_data: identity.ad_user_data ? "GRANTED" : "DENIED",
            ad_personalization: identity.ad_personalization ? "GRANTED" : "DENIED"
          },
          events: [{ name: "purchase", params: { ...purchase, content_group: "buying_landing",
            page_path: "/try-fresh-goat-milk-in-pune", session_id: identity.session_id ?? undefined, engagement_time_msec: 1 } }]
        })
      });
      if (!response.ok) continue;
      await statement(db, "UPDATE checkout_conversion_delivery SET delivered_at=? WHERE transaction_id=?",
        nowSeconds(), purchase.transaction_id).run();
      delivered++;
    } catch {
      // A future maintenance run can retry after the lease expires. GA4 deduplicates by transaction_id.
    }
  }
  await statement(db, "DELETE FROM checkout_attribution WHERE created_at<?", now - 72 * 3600).run();
  return { configured: true, delivered };
}
