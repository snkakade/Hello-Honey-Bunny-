import { deliveryRoutes } from "../../src/data/deliveryRoutes";
import { calculateQuote, pinPattern } from "../../src/server/commerce/pricing";
import { readPricing, type PricingEnv } from "../../src/server/commerce/sheets";
import { accessHash, razorpay, razorpayConfig, verifySignature, type ProviderPayment } from "../../src/server/commerce/razorpay";
import { reconcileEvent, reconcileOrder, subscriptionBy, verifySubscriptionProvider } from "../../src/server/commerce/reconcile";
import { syncOperations, type OperationsEnv } from "../../src/server/commerce/sync";
import { audit, nowSeconds, statement, syncJob, type CommerceDb, type Order, type Quote } from "../../src/server/commerce/store";

type Env = OperationsEnv & PricingEnv & Parameters<typeof razorpayConfig>[0] & {
  COMMERCE_DB?: CommerceDb;
  COMMERCE_LIMITER?: { limit(input: { key: string }): Promise<{ success: boolean }> };
  CHECKOUT_ENABLED?: string;
  SUBSCRIPTIONS_ENABLED?: string;
  COMMERCE_ADMIN_TOKEN_HASH?: string;
  SUBSCRIPTION_TOTAL_COUNT?: string;
  QUOTE_VALIDITY_SECONDS?: string;
};

const json = (data: unknown, status = 200) => Response.json(data, { status, headers: { "Cache-Control": "no-store" } });
const manual = () => json({ enabled: false, requiresManualConfirmation: true, message: "Please contact us on WhatsApp to confirm availability and charges." }, 503);
const bad = () => json({ error: "Please check the request details." }, 400);
const unauthorized = () => json({ error: "Authentication required." }, 401);
const conflict = () => json({ error: "The request needs staff confirmation before it can continue." }, 409);
const internalId = /^[a-zA-Z0-9_-]{1,80}$/;

function paymentConfig(env: Env) {
  const config = razorpayConfig(env);
  if (!config.webhookSecret) throw new Error("Payment webhook unavailable");
  return config;
}

class InvalidBody extends Error {}
async function getBody(request: Request) {
  if (!request.headers.get("content-type")?.includes("application/json")) throw new InvalidBody();
  const raw = await request.text();
  if (raw.length > 65536) throw new InvalidBody();
  try {
    const body = JSON.parse(raw);
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new InvalidBody();
    return { raw, body };
  } catch {
    throw new InvalidBody();
  }
}

function token(request: Request) {
  return /^Bearer ([A-Za-z0-9_-]{32,160})$/.exec(request.headers.get("authorization") ?? "")?.[1];
}

async function requireCustomer(db: CommerceDb, request: Request) {
  const bearer = token(request);
  if (!bearer) return null;
  return statement(db, "SELECT id FROM customers WHERE access_hash=?", await accessHash(bearer)).first<{ id: string }>();
}

async function requireAdmin(env: Env, request: Request) {
  const bearer = token(request);
  if (!bearer || !env.COMMERCE_ADMIN_TOKEN_HASH) return false;
  const expected = env.COMMERCE_ADMIN_TOKEN_HASH;
  const actual = await accessHash(bearer);
  if (expected.length !== actual.length) return false;
  let difference = 0;
  for (let i = 0; i < expected.length; i++) difference |= expected.charCodeAt(i) ^ actual.charCodeAt(i);
  return difference === 0;
}

async function approveQuote(db: CommerceDb, data: Record<string, unknown>) {
  const { quoteId, addressId, runId, batches } = data;
  if (![quoteId, addressId, runId].every(id => typeof id === "string" && internalId.test(id)) || !Array.isArray(batches)) return bad();
  const quote = await statement(db, "SELECT * FROM quotes WHERE id=? AND expires_at>? AND approved_at IS NULL", String(quoteId), nowSeconds()).first<Quote>();
  if (!quote) return conflict();
  const items = JSON.parse(quote.items) as { productId: string; quantity: number }[];
  if (batches.length !== items.length || new Set(batches).size !== items.length) return bad();
  const reservations = await Promise.all(items.map(async (item, index) => {
    const batchId = batches[index];
    if (typeof batchId !== "string" || !internalId.test(batchId)) return null;
    const batch = await statement(db, "SELECT id FROM inventory_batches WHERE id=? AND product_id=?", batchId, item.productId).first();
    return batch ? statement(db, "INSERT INTO reservations VALUES (?,?,?)", quote.id, batchId, item.quantity) : null;
  }));
  if (reservations.some(row => row === null)) return bad();
  try {
    await db.batch([
      ...reservations.map(row => row!),
      statement(db, "UPDATE quotes SET approved_at=?,address_id=?,run_id=? WHERE id=? AND approved_at IS NULL",
        nowSeconds(), String(addressId), String(runId), quote.id),
      syncJob(db, "delivery_run", String(runId)),
      audit(db, "staff", "quote_approved", quote.id)
    ]);
  } catch {
    return conflict();
  }
  return json({ quoteId: quote.id, approved: true });
}

async function handle(request: Request, env: Env) {
  const { pathname } = new URL(request.url);
  const route = pathname.replace(/^\/api\//, "");
  if (request.method === "GET" && route === "delivery/routes") return json({ routes: deliveryRoutes });
  const post = request.method === "POST";
  if (post && route !== "webhooks/razorpay" && request.headers.has("origin") &&
      request.headers.get("origin") !== new URL(request.url).origin) return unauthorized();

  if (route !== "webhooks/razorpay") {
    const ip = request.headers.get("cf-connecting-ip") ?? "unknown";
    const key = await accessHash(ip);
    if (env.COMMERCE_LIMITER) {
      if (!(await env.COMMERCE_LIMITER.limit({ key })).success) return json({ error: "Please try again shortly." }, 429);
    } else if (env.COMMERCE_DB) {
      const minute = Math.floor(nowSeconds() / 60);
      const counted = await statement(env.COMMERCE_DB, `INSERT INTO commerce_rate_limits VALUES (?,?,1)
        ON CONFLICT(bucket_key,minute) DO UPDATE SET requests=requests+1 RETURNING requests`, key, minute).first<{ requests: number }>();
      if (!counted || counted.requests > 30) return json({ error: "Please try again shortly." }, 429);
    }
  }

  if (request.method === "GET" && route === "checkout/readiness") {
    if (env.CHECKOUT_ENABLED !== "true" || !env.COMMERCE_DB || !env.COMMERCE_ADMIN_TOKEN_HASH) return json({ enabled: false });
    paymentConfig(env);
    const pricing = await readPricing(env, true);
    return json({ enabled: pricing.fees.size > 0 });
  }

  if (request.method === "GET" && route === "catalog") {
    const { products, plans } = await readPricing(env, true);
    return json({ products, plans, currency: "INR", checkoutEnabled: env.CHECKOUT_ENABLED === "true", subscriptionsRequireConfirmation: true });
  }
  if (post && route === "delivery/check") {
    const { body: { pinCode } } = await getBody(request);
    if (typeof pinCode !== "string" || !pinPattern.test(pinCode)) return bad();
    const pricing = await readPricing(env, true);
    const deliveryFeePaise = pricing.fees.get(pinCode) ?? null;
    return json({ pinCode, approved: deliveryFeePaise !== null, deliveryFeePaise, currency: "INR",
      requiresAddressConfirmation: true, requiresManualConfirmation: deliveryFeePaise === null });
  }

  const db = env.COMMERCE_DB;
  if (!db) return manual();

  if (post && route === "webhooks/razorpay") {
    const config = razorpayConfig(env);
    const { raw, body } = await getBody(request);
    const eventId = request.headers.get("x-razorpay-event-id");
    if (!eventId || !/^[\w-]{1,128}$/.test(eventId) || !config.webhookSecret ||
      !await verifySignature(config.webhookSecret, raw, request.headers.get("x-razorpay-signature"))) return unauthorized();
    if (typeof body.event !== "string" || !body.payload || typeof body.payload !== "object") return bad();
    await reconcileEvent(db, config, `${config.mode}:${eventId}`, body.event, body.payload);
    return json({ received: true });
  }

  if (route.startsWith("admin/")) {
    if (!await requireAdmin(env, request)) return unauthorized();
    if (post && route === "admin/sync-operations") return json(await syncOperations(db, env));
    if (post && route === "admin/approve-quote") return approveQuote(db, (await getBody(request)).body);
    if (post && route === "admin/release-expired-quotes") {
      const now = nowSeconds();
      // Once a provider order may exist, staff must reconcile it before releasing capacity.
      const eligible = "expires_at<=? AND approved_at IS NOT NULL AND NOT EXISTS (SELECT 1 FROM orders WHERE quote_id=quotes.id)";
      await db.batch([
        statement(db, "DELETE FROM commerce_rate_limits WHERE minute<?", Math.floor(now / 60) - 10),
        statement(db, `DELETE FROM reservations WHERE quote_id IN (SELECT id FROM quotes WHERE ${eligible})`, now),
        statement(db, `UPDATE quotes SET approved_at=NULL, run_id=NULL WHERE ${eligible}`, now),
        audit(db, "staff", "expired_quote_capacity_released", "quotes")
      ]);
      return json({ ok: true });
    }
    if (request.method === "GET" && route === "admin/reconciliation") {
      const [orders, subscriptions, jobs] = await Promise.all([
        db.prepare("SELECT id,provider_order_id,total_paise,payment_status,fulfilment_status FROM orders ORDER BY rowid DESC LIMIT 100").all(),
        db.prepare("SELECT id,provider_subscription_id,agreed_paise,mandate_status FROM subscriptions ORDER BY rowid DESC LIMIT 100").all(),
        db.prepare("SELECT id,status,attempts FROM sync_jobs WHERE status!='COMPLETE' ORDER BY next_attempt_at LIMIT 100").all()
      ]);
      return json({ orders: orders.results, subscriptions: subscriptions.results, syncJobs: jobs.results });
    }
    return json({ error: "Not found." }, 404);
  }

  const customer = await requireCustomer(db, request);
  if (!customer) return unauthorized();

  if (request.method === "GET" && route === "customer/orders") {
    const { results } = await statement(db, "SELECT id,total_paise,payment_status,fulfilment_status FROM orders WHERE customer_id=? ORDER BY rowid DESC LIMIT 100", customer.id).all();
    return json({ orders: results });
  }
  if (request.method === "GET" && route === "customer/subscriptions") {
    const { results } = await statement(db, "SELECT id,plan_id,agreed_paise,mandate_status FROM subscriptions WHERE customer_id=? ORDER BY rowid DESC LIMIT 100", customer.id).all();
    return json({ subscriptions: results });
  }
  if (post && /^customer\/subscriptions\/(pause|cancel)-request$/.test(route)) {
    const { body } = await getBody(request);
    if (typeof body.subscriptionId !== "string") return bad();
    const sub = await subscriptionBy(db, body.subscriptionId);
    if (sub?.customer_id !== customer.id) return unauthorized();
    const kind = route.endsWith("pause-request") ? "PAUSE" : "CANCEL";
    await statement(db, "INSERT OR IGNORE INTO subscription_requests (id,subscription_id,kind,created_at) VALUES (?,?,?,?)",
      crypto.randomUUID(), sub.id, kind, nowSeconds()).run();
    return json({ status: "PENDING" }, 202);
  }
  if (!post) return json({ error: "Not found." }, 404);

  if (route === "checkout/quote-status") {
    if (env.CHECKOUT_ENABLED !== "true") return manual();
    const { body } = await getBody(request);
    if (typeof body.quoteId !== "string" || !internalId.test(body.quoteId)) return bad();
    const quote = await statement(db, "SELECT * FROM quotes WHERE id=? AND customer_id=?", body.quoteId, customer.id).first<Quote>();
    if (!quote) return json({ error: "Quote not found." }, 404);
    const order = await statement(db, "SELECT * FROM orders WHERE quote_id=?", quote.id).first<Order>();
    const paymentRecorded = ["CAPTURED", "PARTIALLY_REFUNDED", "REFUNDED"].includes(order?.payment_status ?? "");
    const expired = quote.expires_at <= nowSeconds();
    return json({
      quoteId: quote.id, pinCode: quote.pin, items: JSON.parse(quote.items),
      subtotalPaise: quote.subtotal_paise, deliveryFeePaise: quote.delivery_paise, totalPaise: quote.total_paise,
      state: paymentRecorded ? "recorded" : expired ? "expired" : quote.approved_at ? "approved" : "pending",
      paymentStatus: order?.payment_status ?? "UNPAID"
    });
  }

  if (route === "checkout/quote") {
    if (env.CHECKOUT_ENABLED !== "true" || !env.COMMERCE_ADMIN_TOKEN_HASH) return manual();
    paymentConfig(env);
    const { body } = await getBody(request);
    if (typeof body.pinCode !== "string" || !pinPattern.test(body.pinCode)) return bad();
    const pricing = await readPricing(env);
    let quote;
    try { quote = calculateQuote(pricing, body.pinCode, body.items); } catch { return bad(); }
    if (!quote) return manual();
    const id = crypto.randomUUID();
    const version = await accessHash(JSON.stringify([pricing.products, pricing.plans, [...pricing.fees].sort()]));
    const validity = Number(env.QUOTE_VALIDITY_SECONDS ?? 900);
    if (!Number.isSafeInteger(validity) || validity < 60 || validity > 3600) return manual();
    const expiresAt = nowSeconds() + validity;
    await db.batch([
      statement(db, "INSERT OR IGNORE INTO pricing_versions VALUES (?,?,?)", version, JSON.stringify([pricing.products, pricing.plans]), nowSeconds()),
      statement(db, "INSERT OR IGNORE INTO delivery_rates VALUES (?,?,?)", version, body.pinCode, quote.deliveryFeePaise),
      statement(db, `INSERT INTO quotes (id,customer_id,pin,pricing_version,items,subtotal_paise,delivery_paise,total_paise,expires_at)
        VALUES (?,?,?,?,?,?,?,?,?)`, id, customer.id, body.pinCode, version, JSON.stringify(quote.items),
        quote.subtotalPaise, quote.deliveryFeePaise, quote.totalPaise, expiresAt)
    ]);
    return json({ quoteId: id, expiresAt, ...quote }, 201);
  }

  if (route === "checkout/create-order") {
    if (env.CHECKOUT_ENABLED !== "true") return manual();
    const { body } = await getBody(request);
    if (typeof body.quoteId !== "string") return bad();
    const config = paymentConfig(env);
    const quote = await statement(db, "SELECT * FROM quotes WHERE id=? AND customer_id=?", body.quoteId, customer.id).first<Quote>();
    if (!quote?.approved_at || quote.expires_at <= nowSeconds()) return conflict();
    const items = JSON.parse(quote.items) as { productId: string; quantity: number; unitPricePaise: number }[];
    const current = calculateQuote(await readPricing(env), quote.pin, items);
    if (!current || current.totalPaise !== quote.total_paise || current.items.some((item,index) => item.unitPricePaise !== items[index].unitPricePaise)) {
      return json({ error: "Pricing changed. Please request and approve a new quote." }, 409);
    }
    const order = await statement(db, "SELECT * FROM orders WHERE quote_id=?", quote.id).first<Order>();
    if (["CAPTURED", "PARTIALLY_REFUNDED", "REFUNDED"].includes(order?.payment_status ?? "")) return conflict();
    if (order?.provider_order_id) return json({ orderId: order.id, providerOrderId: order.provider_order_id, keyId: config.keyId, amount: order.total_paise, currency: "INR" });
    const orderId = crypto.randomUUID();
    try {
      await db.batch([
        statement(db, `INSERT INTO orders (id,quote_id,customer_id,total_paise,payment_status,fulfilment_status)
          SELECT ?,id,customer_id,total_paise,'PROCESSING','AWAITING_PAYMENT' FROM quotes
          WHERE id=? AND customer_id=? AND expires_at>? AND approved_at IS NOT NULL`, orderId, quote.id, customer.id, nowSeconds()),
        ...items.map(item => statement(db, "INSERT INTO order_items VALUES (?,?,?,?)", orderId, item.productId, item.quantity, item.unitPricePaise)),
        ...items.map(item => syncJob(db, "order_items", `${orderId}:${item.productId}`)),
        syncJob(db, "customer", customer.id),
        audit(db, customer.id, "order_creation_started", orderId)
      ]);
    } catch {
      return conflict();
    }
    // A timeout leaves the local order for staff reconciliation. Repeating the POST cannot create a second provider order.
    const provider = await razorpay<{ id: string; amount: number; currency: string }>(config, "orders", {
      amount: quote.total_paise, currency: "INR", receipt: orderId, notes: { hhb_order_id: orderId }
    });
    if (!/^order_[A-Za-z0-9]+$/.test(provider.id) || provider.amount !== quote.total_paise || provider.currency !== "INR") throw new Error("Provider order mismatch");
    await db.batch([
      statement(db, "UPDATE orders SET provider_order_id=? WHERE id=?", provider.id, orderId),
      audit(db, customer.id, "order_created", orderId)
    ]);
    return json({ orderId, providerOrderId: provider.id, keyId: config.keyId, amount: quote.total_paise, currency: "INR" }, 201);
  }

  if (route === "checkout/verify") {
    const { body } = await getBody(request);
    if (typeof body.orderId !== "string" || typeof body.razorpay_payment_id !== "string" || !/^pay_[A-Za-z0-9]+$/.test(body.razorpay_payment_id)) return bad();
    const config = razorpayConfig(env);
    const order = await statement(db, "SELECT * FROM orders WHERE id=? AND customer_id=?", body.orderId, customer.id).first<Order>();
    if (!order?.provider_order_id || !await verifySignature(config.secret, `${order.provider_order_id}|${body.razorpay_payment_id}`, body.razorpay_signature)) return unauthorized();
    const payment = await razorpay<ProviderPayment>(config, `payments/${body.razorpay_payment_id}`);
    if (payment.id !== body.razorpay_payment_id) return unauthorized();
    const status = await reconcileOrder(db, order, payment);
    let purchase;
    if (status === "CAPTURED" && config.mode === "live" && body.analyticsConsent === true) {
      const items = await statement(db, "SELECT product_id,quantity,unit_paise FROM order_items WHERE order_id=? ORDER BY product_id", order.id)
        .all<{ product_id: string; quantity: number; unit_paise: number }>();
      const claim = await statement(db, "INSERT OR IGNORE INTO purchase_measurement VALUES (?,?)", order.id, nowSeconds()).run();
      const subtotal = items.results.reduce((sum, item) => sum + item.unit_paise * item.quantity, 0);
      if (claim.meta.changes === 1) purchase = {
        transaction_id: order.id, currency: "INR",
        value: subtotal / 100,
        shipping: (order.total_paise - subtotal) / 100,
        items: items.results.map(item => ({ item_id: item.product_id, quantity: item.quantity, price: item.unit_paise / 100 }))
      };
    }
    return json({ status, purchase });
  }

  if (route === "subscriptions/check") {
    const { body } = await getBody(request);
    if (typeof body.addressId !== "string" || typeof body.planId !== "string") return bad();
    const service = await statement(db, `SELECT s.approved FROM serviceability s JOIN customer_addresses a ON a.id=s.address_id
      JOIN subscription_plans p ON p.frequency=s.frequency WHERE a.id=? AND a.customer_id=? AND p.id=? AND p.active=1`,
    body.addressId, customer.id, body.planId).first<{ approved: number }>();
    return json({ eligible: service?.approved === 1, requiresManualConfirmation: true });
  }

  if (route === "subscriptions/create") {
    // Subscription capacity and mandate behavior must be proved in Test before Live is wired.
    if (env.SUBSCRIPTIONS_ENABLED !== "true" || env.RAZORPAY_MODE !== "test") return manual();
    const cycleCount = Number(env.SUBSCRIPTION_TOTAL_COUNT);
    if (!Number.isSafeInteger(cycleCount) || cycleCount < 1) return manual();
    const { body } = await getBody(request);
    if (typeof body.subscriptionId !== "string") return bad();
    const sub = await subscriptionBy(db, body.subscriptionId);
    if (!sub || sub.customer_id !== customer.id || !sub.provider_plan_id) return unauthorized();
    const approval = await statement(db, `SELECT ap.start_at,sp.id AS plan_id,sp.product_id,sp.total_paise
      FROM subscription_approvals ap JOIN subscriptions sub ON sub.id=ap.subscription_id
      JOIN subscription_plans sp ON sp.id=sub.plan_id
      JOIN serviceability svc ON svc.address_id=sub.address_id AND svc.frequency=sp.frequency
      WHERE sub.id=? AND ap.cycle_count=? AND ap.capacity_reviewed=1 AND svc.approved=1
      AND sp.active=1 AND ap.terms_version<>'' AND ap.accepted_at>0 AND ap.approved_at>0`,
    sub.id, cycleCount).first<{ start_at: number; plan_id: string; product_id: string; total_paise: number }>();
    if (!approval || approval.start_at <= nowSeconds() || approval.total_paise !== sub.agreed_paise) return conflict();
    const pricing = await readPricing(env);
    if (!pricing.plans.some(plan => plan.id === approval.plan_id && plan.amountPaise === sub.agreed_paise)) return conflict();
    const config = razorpayConfig(env);
    const providerPlan = await razorpay<{ id: string; period: string; interval: number; item: { amount: number; currency: string } }>(
      config, `plans/${encodeURIComponent(sub.provider_plan_id)}`);
    if (providerPlan.id !== sub.provider_plan_id || providerPlan.period !== "weekly" || providerPlan.interval !== 4 ||
      providerPlan.item.amount !== sub.agreed_paise || providerPlan.item.currency !== "INR") return conflict();
    if (sub.provider_subscription_id) return json({ subscriptionId: sub.id, providerSubscriptionId: sub.provider_subscription_id, keyId: config.keyId });
    const claim = await statement(db, "UPDATE subscriptions SET mandate_status='CREATING' WHERE id=? AND mandate_status='APPROVED' AND provider_subscription_id IS NULL", sub.id).run();
    if (claim.meta.changes !== 1) return conflict();
    const result = await razorpay<{ id: string; status: string; plan_id: string }>(config, "subscriptions", {
      plan_id: sub.provider_plan_id, total_count: cycleCount, quantity: 1, customer_notify: false, start_at: approval.start_at,
      notes: { hhb_subscription_id: sub.id, hhb_plan_code: approval.plan_id }
    });
    if (!/^sub_[A-Za-z0-9]+$/.test(result.id) || result.plan_id !== sub.provider_plan_id) throw new Error("Provider subscription mismatch");
    await db.batch([
      statement(db, "UPDATE subscriptions SET provider_subscription_id=?,mandate_status=? WHERE id=?", result.id, result.status, sub.id),
      audit(db, customer.id, "test_subscription_created", sub.id)
    ]);
    return json({ subscriptionId: sub.id, providerSubscriptionId: result.id, keyId: config.keyId }, 201);
  }
  if (route === "subscriptions/verify") {
    const { body } = await getBody(request);
    if (typeof body.subscriptionId !== "string" || typeof body.razorpay_payment_id !== "string" ||
      !/^pay_[A-Za-z0-9]+$/.test(body.razorpay_payment_id)) return bad();
    const sub = await subscriptionBy(db, body.subscriptionId);
    if (!sub?.provider_subscription_id || sub.customer_id !== customer.id) return unauthorized();
    const config = razorpayConfig(env);
    if (!await verifySignature(config.secret, `${body.razorpay_payment_id}|${sub.provider_subscription_id}`, body.razorpay_signature)) return unauthorized();
    const actual = await verifySubscriptionProvider(config, sub);
    if (actual.id !== sub.provider_subscription_id || actual.plan_id !== sub.provider_plan_id) return unauthorized();
    await statement(db, "UPDATE subscriptions SET mandate_status=? WHERE id=?", actual.status, sub.id).run();
    return json({ mandateStatus: actual.status, fundingConfirmedByWebhook: true });
  }
  return json({ error: "Not found." }, 404);
}

export async function onRequest({ request, env }: { request: Request; env: Env }) {
  try {
    return await handle(request, env);
  } catch (error) {
    if (error instanceof InvalidBody) return bad();
    return manual();
  }
}
