import { recordOfflineOrder } from "../../src/server/commerce/offline-order";
import { workbookBridge, type BridgeEnv } from "../../src/server/commerce/workbook-bridge";
import { allowDispatchLogin, applyDispatchAction, clearDispatchSession, createDispatchSession, dispatchCredentials, dispatchMessage, dispatchOrder, dispatchOrderPayment, dispatchSessionActor, dispatchTiming, isDispatchStaff, publicOrder, tokenOrder } from "../../src/server/commerce/dispatch";
import { deliverDispatchNotifications, scanDispatchExceptions, type NotificationEnv } from "../../src/server/commerce/dispatch-notifications";
import { acknowledgeBrowserPurchase, claimOrderBrowserPurchase, deliverCheckoutConversions, hasServerMeasurement, storeCheckoutAttribution } from "../../src/server/commerce/checkout-measurement";
import { deliveryRoutes } from "../../src/data/deliveryRoutes";
import { calculateQuote, pinPattern, productIds } from "../../src/server/commerce/pricing";
import { applyGuestCoupon, validGuestCoupon, guestByHash, guestById, guestPrice, guestStatus, guestTotals, submitGuest } from "../../src/server/commerce/guest-checkout";
import { recoverExpiredCheckoutStock } from "../../src/server/commerce/checkout-recovery";
import { releaseUnusedCheckoutStock, reserveGuestCheckout } from "../../src/server/commerce/instant-checkout";
import { readPricing, type PricingEnv } from "../../src/server/commerce/sheets";
import { accessHash, providerPaymentMethod, razorpay, razorpayConfig, RazorpayApiError, verifySignature, type ProviderPayment } from "../../src/server/commerce/razorpay";
import { checkRazorpayRefund, reconcileEvent, reconcileOrder, subscriptionBy, verifySubscriptionProvider } from "../../src/server/commerce/reconcile";
import { syncOperations, type OperationsEnv } from "../../src/server/commerce/sync";
import { subscriptionCheckout, type SubscriptionCheckoutEnv } from "../../src/server/commerce/subscription-checkout";
import { audit, nowSeconds, statement, syncJob, type CommerceDb, type Order, type Quote } from "../../src/server/commerce/store";

type Env = BridgeEnv & NotificationEnv & OperationsEnv & PricingEnv & SubscriptionCheckoutEnv & {
  COMMERCE_DB?: CommerceDb;
  COMMERCE_LIMITER?: { limit(input: { key: string }): Promise<{ success: boolean }> };
  CHECKOUT_ENABLED?: string;
  INSTANT_CHECKOUT_ENABLED?: string;
  COMMERCE_ADMIN_TOKEN_HASH?: string;
  CHECKOUT_MAINTENANCE_TOKEN_HASH?: string;
  DISPATCH_STAFF_CREDENTIALS?: string;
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
  if (config.mode === "live" && !config.webhookSecret) throw new Error("Payment webhook unavailable");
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
  const id = String(quoteId);
  const now = nowSeconds();
  const guest = await guestById(db, id);
  const quote = await statement(db, "SELECT * FROM quotes WHERE id=? AND expires_at>? AND approved_at IS NULL", id, now).first<Quote>();
  if (guest ? guest.quote_id || guest.declined_at || guest.expires_at <= now : !quote) return conflict();
  const price = guest ? guestPrice(guest) : null;
  const items = (price?.items ?? JSON.parse(quote!.items)) as { productId: string; quantity: number }[];
  if (batches.length !== items.length || new Set(batches).size !== items.length) return bad();
  const reservations = await Promise.all(items.map(async (item, index) => {
    const batchId = batches[index];
    if (typeof batchId !== "string" || !internalId.test(batchId)) return null;
    const batch = await statement(db, "SELECT id FROM inventory_batches WHERE id=? AND product_id=?", batchId, item.productId).first();
    return batch ? statement(db, "INSERT INTO reservations VALUES (?,?,?)", id, batchId, item.quantity) : null;
  }));
  if (reservations.some(row => row === null)) return bad();
  const prepareGuestQuote = [];
  if (guest && price) {
    const { customerId, handoverAt } = data;
    if (typeof customerId !== "string" || !internalId.test(customerId)) return bad();
    const run = await statement(db, "SELECT service_date FROM delivery_runs WHERE id=?", String(runId)).first<{ service_date: string }>();
    if (!run) return conflict();
    const limit = guest.method === "pickup" ? 3600 : guest.method === "courier" ? 86400 : 604800;
    if (typeof handoverAt !== "number" || !Number.isSafeInteger(handoverAt) || handoverAt <= now || handoverAt > now + limit ||
        new Date((handoverAt + 19800) * 1000).toISOString().slice(0, 10) !== run.service_date) return bad();
    const expiresAt = Math.min(now + 900, handoverAt);
    prepareGuestQuote.push(
      statement(db, "INSERT OR IGNORE INTO pricing_versions VALUES (?,?,?)", price.pricingVersion, price.catalogSnapshot, now),
      statement(db, "INSERT OR IGNORE INTO delivery_rates VALUES (?,?,?)", price.pricingVersion, guest.pin,
        price.deliveryFeePaise + (price.deliveryDiscountPaise ?? 0)),
      statement(db, `INSERT INTO quotes (id,customer_id,pin,pricing_version,items,subtotal_paise,delivery_paise,total_paise,expires_at)
        SELECT q.id,c.id,q.pin,?,?,?,?,?,? FROM checkout_requests q JOIN customers c ON c.id=? AND c.verified_contact=q.phone
        WHERE q.id=? AND q.expires_at>? AND q.quote_id IS NULL AND q.declined_at IS NULL`,
        price.pricingVersion, JSON.stringify(items), price.subtotalPaise, price.deliveryFeePaise, price.totalPaise, expiresAt, customerId, id, now),
      statement(db, "UPDATE checkout_requests SET quote_id=?,service_date=?,handover_at=? WHERE id=?", id, run.service_date, handoverAt, id)
    );
  }
  try {
    await db.batch([
      ...prepareGuestQuote,
      ...reservations.map(row => row!),
      statement(db, "UPDATE quotes SET approved_at=?,address_id=?,run_id=? WHERE id=? AND approved_at IS NULL",
        now, String(addressId), String(runId), id),
      syncJob(db, "delivery_run", String(runId)),
      audit(db, "staff", "quote_approved", id)
    ]);
  } catch {
    return conflict();
  }
  return json({ quoteId: id, approved: true });
}

async function handle(request: Request, env: Env) {
  const { pathname } = new URL(request.url);
  const route = pathname.replace(/^\/api\//, "");
  if (request.method === "GET" && route === "delivery/routes") return json({ routes: deliveryRoutes });
  const post = request.method === "POST";
  const instant = env.INSTANT_CHECKOUT_ENABLED === "true";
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

  if (request.method === "GET" && route === "checkout/stock") {
    if (!instant || env.CHECKOUT_ENABLED !== "true" || !env.COMMERCE_DB) return json({ stock: null });
    const { results } = await statement(env.COMMERCE_DB,
      "SELECT product_id,available FROM checkout_stock WHERE product_id IN (?,?)", ...productIds
    ).all<{ product_id: string; available: number }>();
    // The storefront limits the quantity per order even if more bottles are in stock.
    const stock = Object.fromEntries(productIds.map(id => [id, Math.min(15, results.find(row => row.product_id === id)?.available ?? 0)]));
    return json({ stock });
  }

  if (post && route === "checkout/guest-options") {
    const { body: { pinCode, productId, quantity = 1, couponCode } } = await getBody(request);
    if (typeof pinCode !== "string" || (pinCode !== "" && !pinPattern.test(pinCode)) || !productIds.some(id => id === productId) ||
        typeof quantity !== "number" || !Number.isInteger(quantity) || quantity < 1 || quantity > 24) return bad();
    const catalog = await readPricing(env, true);
    const deliveryAvailable = catalog.fees.has(pinCode);
    if (!deliveryAvailable && !instant) return json({ enabled: false });
    const applied = await validGuestCoupon(couponCode, env);
    if (couponCode !== undefined && couponCode !== "" && !applied) return json({ error: "That coupon code is invalid." }, 400);
    const quote = applyGuestCoupon(calculateQuote(catalog, pinCode, [{ productId, quantity }], !deliveryAvailable)!, applied);
    const pricing = { subtotalPaise: quote.subtotalPaise, deliveryFeePaise: quote.deliveryFeePaise,
      ...(applied ? { discountPaise: quote.discountPaise, deliveryDiscountPaise: quote.deliveryDiscountPaise } : {}) };
    if (env.CHECKOUT_ENABLED === "true" && env.COMMERCE_DB && env.COMMERCE_ADMIN_TOKEN_HASH) {
      try {
        const mode = paymentConfig(env).mode;
        const stock = instant ? await statement(env.COMMERCE_DB, "SELECT available FROM checkout_stock WHERE product_id=?", String(productId))
          .first<{ available: number }>() : null;
        return json({ enabled: true, mode, ...(env.FULFILMENT_OPERATIONS_ENABLED === "true" && env.WHATSAPP_ACCESS_TOKEN ? { whatsappUpdatesAvailable: true } : {}), ...(instant ? { instant: true, stockAvailable: (stock?.available ?? 0) >= quantity, deliveryAvailable } : {}), ...pricing });
      }
      catch { return json({ enabled: false, ...pricing }); }
    }
    return json({ enabled: false, ...pricing });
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

  if (post && /^subscription-checkout\/(options|create|status|verify)$/.test(route)) {
    const bearer = token(request);
    return subscriptionCheckout(route.split("/")[1], (await getBody(request)).body, env, bearer ? await accessHash(bearer) : null);
  }

  const db = env.COMMERCE_DB;
  if (!db) return manual();

  if (post && route === "maintenance/workbook" && env.FULFILMENT_OPERATIONS_ENABLED === "true") {
    if (!await requireAdmin({...env,COMMERCE_ADMIN_TOKEN_HASH:env.WORKBOOK_BRIDGE_TOKEN_HASH},request)) return unauthorized();
    const {body}=await getBody(request);
    const result=await workbookBridge(db,env,body);
    return json(result,"error" in result ? 400 : 200);
  }

  if (post && route === "maintenance/checkout") {
    if (!await requireAdmin({ ...env, COMMERCE_ADMIN_TOKEN_HASH: env.CHECKOUT_MAINTENANCE_TOKEN_HASH }, request)) return unauthorized();
    await releaseUnusedCheckoutStock(db, nowSeconds()).run();
    const [stock, conversions] = await Promise.all([
      recoverExpiredCheckoutStock(db, paymentConfig(env)), deliverCheckoutConversions(db, env, 60)
    ]);
    const operations = env.FULFILMENT_OPERATIONS_ENABLED === "true" ? await (async () => {
      await scanDispatchExceptions(db);
      const [notifications, sheets] = await Promise.allSettled([
        deliverDispatchNotifications(db, env, new URL(request.url).origin),
        env.SHEETS_SYNC_ENABLED === "true" ? syncOperations(db, env) : Promise.resolve("not configured")
      ]);
      return {
        notifications: notifications.status === "fulfilled" ? notifications.value : "unavailable",
        sheets: sheets.status === "fulfilled" ? sheets.value : "unavailable"
      };
    })().catch(() => "unavailable") : undefined;
    return json({ stock, conversions, operations });
  }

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

  if (post && route === "order-status" && env.FULFILMENT_OPERATIONS_ENABLED === "true") {
    const { body } = await getBody(request);
    const order = await tokenOrder(db,env,body.token);
    return order ? json(publicOrder(order,env)) : json({error:"This order link is unavailable."},404);
  }

  if (route.startsWith("admin/")) {
    if (post && route === "admin/dispatch" && env.FULFILMENT_OPERATIONS_ENABLED === "true") {
      const { body } = await getBody(request);
      const { reference, action, note } = body;
      if (request.headers.get("origin") !== new URL(request.url).origin) return unauthorized();
      const sessionReply = (data: object, cookie: string) => Response.json(data, {
        headers: { "Cache-Control": "no-store", "Set-Cookie": cookie }
      });
      if (action === "LOCK") return sessionReply({ actor: null }, clearDispatchSession());
      const credentials = dispatchCredentials(env.DISPATCH_STAFF_CREDENTIALS);
      if (action === "UNLOCK") {
        const pin = /^Bearer (\d{7})$/.exec(request.headers.get("authorization") ?? "")?.[1];
        const actor: unknown = body.actor;
        if (!credentials || !pin || !isDispatchStaff(actor)) return unauthorized();
        const ip = request.headers.get("cf-connecting-ip") ?? "unknown";
        if (!await allowDispatchLogin(db, actor, ip)) {
          return json({ error: "Too many sign-in attempts. Wait up to 10 minutes and try again." }, 429);
        }
        if (!await verifySignature(credentials.secret, `dispatch-pin:${actor}:${pin}`, credentials.hashes[actor])) return unauthorized();
        return sessionReply({ actor }, await createDispatchSession(credentials.sessionSecret, actor));
      }
      const actor = await dispatchSessionActor(request, credentials?.sessionSecret);
      if (!actor) return unauthorized();
      if (action === "SESSION") return json({ actor });
      if (action === "FIND_CUSTOMERS") {
        const query = typeof body.query === "string" ? body.query.trim() : "";
        if (query.length < 2 || query.length > 120) return bad();
        const { results } = await statement(db, `WITH matching AS (
          SELECT trim(json_extract(q.snapshot,'$.checkoutContact.name')) AS name,
            json_extract(q.snapshot,'$.checkoutContact.email') AS email,
            q.phone, q.address, q.pin, q.method,
            ROW_NUMBER() OVER (PARTITION BY q.phone ORDER BY o.rowid DESC) AS customer_rank
          FROM checkout_requests q JOIN orders o ON o.quote_id=q.quote_id
          WHERE q.phone IS NOT NULL AND o.payment_status IN ('CAPTURED','PARTIALLY_REFUNDED','REFUNDED')
            AND instr(lower(CASE WHEN json_valid(q.snapshot)
              THEN json_extract(q.snapshot,'$.checkoutContact.name') END), lower(?)) > 0
        )
        SELECT name,email,phone,address,pin,method FROM matching
        WHERE customer_rank=1 ORDER BY name COLLATE NOCASE,phone LIMIT 8`, query).all();
        return json({ customers: results });
      }
      if (action === "NEW_ORDER") {
        const result = await recordOfflineOrder(db, body, actor);
        return "error" in result ? json({ error: result.error }, result.status) : json(result, 201);
      }
      if (action === "QUEUE") {
        const queueOrders = `SELECT o.id,COALESCE(q.id,o.id) AS reference,q.method,w.owner,w.stage,o.fulfilment_status AS status,
            CASE WHEN json_valid(q.snapshot) THEN NULLIF(trim(json_extract(q.snapshot,'$.checkoutContact.name')), '') END AS customerName,
            CASE WHEN json_valid(q.snapshot) THEN json_extract(q.snapshot,'$.checkoutContact.submittedAt') END AS placedAt,
            (SELECT MIN(p.captured_at) FROM payments p WHERE p.order_id=o.id) AS paidAt,
            (SELECT CASE WHEN COUNT(*)=1 THEN MIN(product_id) END FROM order_items WHERE order_id=o.id) AS productId,
            (SELECT SUM(quantity) FROM order_items WHERE order_id=o.id) AS quantity`;
        const queueSource = `FROM fulfilment_work w JOIN orders o ON o.id=w.order_id
            LEFT JOIN checkout_requests q ON q.quote_id=o.quote_id`;
        const [orders, completed, exceptions] = await Promise.all([
          statement(db,`${queueOrders} ${queueSource} WHERE o.fulfilment_status IN ('REQUESTED','CONFIRMED','OUT_FOR_DELIVERY','FAILED_DELIVERY')
            AND o.payment_status IN ('CAPTURED','PARTIALLY_REFUNDED')
            ORDER BY o.fulfilment_status IN ('REQUESTED','FAILED_DELIVERY') DESC,w.owner IS NULL DESC,q.service_date,w.created_at LIMIT 100`).all(),
          statement(db,`${queueOrders}, COALESCE(
            (SELECT MAX(a.created_at) FROM dispatch_actions a
              WHERE a.order_id=o.id AND a.kind='DELIVERED' AND a.result='Applied'), w.updated_at
            ) AS completedAt
            ${queueSource} WHERE o.fulfilment_status='DELIVERED'
              OR (o.fulfilment_status='CANCELLED' AND o.payment_status IN ('CAPTURED','PARTIALLY_REFUNDED','REFUNDED'))
            ORDER BY completedAt DESC, o.id DESC LIMIT 100`).all(),
          statement(db,"SELECT reference,kind FROM fulfilment_exceptions WHERE state='OPEN' ORDER BY created_at LIMIT 30").all()
        ]);
        return json({orders:orders.results,completed:completed.results,exceptions:exceptions.results});
      }
      if (typeof reference !== "string" || !internalId.test(reference)) return bad();
      if (action === "TIMING") {
        const order = await dispatchOrder(db, reference);
        return order?.stage ? json(dispatchTiming(order)) : json({ error: "Paid order unavailable." }, 404);
      }
      let refundCheck: Awaited<ReturnType<typeof checkRazorpayRefund>> | undefined;
      if (action === "CHECK_REFUND") {
        const order = await dispatchOrder(db, reference);
        if (!order?.stage) return json({ error: "Paid order unavailable." }, 404);
        const payment = await statement(db, `SELECT id FROM payments WHERE order_id=? AND amount_paise=?
          ORDER BY captured_at,id LIMIT 1`, order.id, order.total_paise).first<{ id: string }>();
        if (!order.provider_order_id || !payment || !/^pay_[a-zA-Z0-9]+$/.test(payment.id)) {
          return json({ error: "This order has no verified Razorpay payment to check." }, 409);
        }
        try {
          refundCheck = await checkRazorpayRefund(db, razorpayConfig(env), order, payment.id);
        } catch {
          return json({ error: "Couldn’t verify the refund with Razorpay. Check the payment in Razorpay or try again." }, 502);
        }
      } else if (action !== undefined) {
        if (typeof action !== "string" || typeof actor !== "string" || typeof note !== "string") return bad();
        const result = await applyDispatchAction(db,reference,action,actor,note);
        if (result !== "Applied") return json({error:result},409);
      }
      const order = await dispatchOrder(db,reference);
      if (!order?.stage) return json({error:"Paid order unavailable."},404);
      const [{ results: updates }, contact, { results: orderItems }, payment, bottleCredit] = await Promise.all([
        statement(db, `SELECT kind,actor,created_at FROM dispatch_actions
          WHERE order_id=? AND result='Applied' ORDER BY created_at DESC,rowid DESC LIMIT 12`, order.id).all(),
        statement(db, `SELECT json_extract(snapshot,'$.checkoutContact.name') AS name,
          json_extract(snapshot,'$.checkoutContact.email') AS email,
          json_extract(snapshot,'$.checkoutContact.firstName') AS firstName,
          json_extract(snapshot,'$.offline.paymentMode') AS offlineMode,
          json_extract(snapshot,'$.offline.paymentReference') AS offlineReference,
          json_extract(snapshot,'$.offline.receivedBy') AS receivedBy,
          json_extract(snapshot,'$.offline.discountPaise') AS discountPaise,
          json_extract(snapshot,'$.offline.deliveryFeePaise') AS offlineDeliveryFeePaise, pin
          FROM checkout_requests WHERE id=? AND json_valid(snapshot)`, order.request_id)
          .first<{ name: unknown; email: unknown; firstName: unknown; offlineMode: string | null; offlineReference: string | null; receivedBy: string | null; discountPaise: number | null; offlineDeliveryFeePaise: number | null; pin: string | null }>(),
        statement(db, `SELECT i.product_id AS productId, p.pack_ml AS packMl, i.quantity
          FROM order_items i LEFT JOIN products p ON i.product_id=p.id
          WHERE i.order_id=? ORDER BY p.pack_ml, i.product_id`, order.id).all<{ productId: string; packMl: number | null; quantity: number }>(),
        dispatchOrderPayment(db, order, env),
        statement(db, "SELECT 1 FROM bottle_credits WHERE order_id=?", order.id).first()
      ]);
      const timing = dispatchTiming(order);
      const offlinePayment = contact?.offlineMode && payment
        ? { ...payment, method: contact.offlineMode, id: contact.offlineReference || null }
        : payment;
      return json({ ...dispatchMessage(order, env, {
        firstName: typeof contact?.firstName === "string" ? contact.firstName.trim() : undefined,
        placedAt: timing.startedFrom === "order" ? timing.startedAt ?? undefined : undefined,
        items: orderItems, payment: offlinePayment
      }),
        address:order.address, deliveryPin:contact?.pin, reorderDeliveryFeePaise:order.method === "delivery" ? contact?.offlineDeliveryFeePaise ?? order.delivery_paise : undefined, owner:order.owner, customerNotifiedAt:order.customer_notified_at,
        refundReviewOpen: Boolean(order.refund_review_open), refundCheck, updates, timing,
        bottleReturnQuantity: !bottleCredit && order.stage === "DELIVERED" && order.payment_status === "CAPTURED"
          && order.method === "delivery" && (contact?.offlineDeliveryFeePaise ?? order.delivery_paise) > 0
          ? orderItems.reduce((quantity, item) => quantity + item.quantity, 0) : undefined,
        razorpayPayment: Boolean(order.provider_order_id && payment && /^pay_[a-zA-Z0-9]+$/.test(payment.id)),
        pickupAddress: order.method === "pickup" || order.method === "courier" ? env.PICKUP_ADDRESS?.trim() : undefined,
        customerName: typeof contact?.name === "string" ? contact.name.trim() || null : null,
        customerEmail: typeof contact?.email === "string" ? contact.email.trim() || null : null, orderItems, payment: offlinePayment,
        ...(contact?.offlineMode ? { receivedBy: contact.receivedBy, discountPaise: contact.discountPaise } : {}) });
    }
    if (!await requireAdmin(env, request)) return unauthorized();
    if (post && route === "admin/sync-operations") return json(await syncOperations(db, env));
    if (post && route === "admin/approve-quote") return approveQuote(db, (await getBody(request)).body);
    if (request.method === "GET" && route === "admin/checkout-requests") {
      const { results } = await statement(db, `SELECT id,pin,product_id,method,phone,address,expires_at
        FROM checkout_requests WHERE quote_id IS NULL AND declined_at IS NULL AND expires_at>?
        ORDER BY expires_at LIMIT 100`, nowSeconds()).all();
      return json({ requests: results });
    }
    if (post && route === "admin/decline-checkout") {
      const { body: { requestId } } = await getBody(request);
      if (typeof requestId !== "string" || !internalId.test(requestId)) return bad();
      const now = nowSeconds();
      const result = await statement(db, `UPDATE checkout_requests SET declined_at=?
        WHERE id=? AND quote_id IS NULL AND declined_at IS NULL AND expires_at>?`, now, requestId, now).run();
      return result.meta.changes === 1 ? json({ declined: true }) : conflict();
    }
    if (request.method === "GET" && route === "admin/inventory") {
      const { results } = await statement(db, `SELECT id,product_id,available,reserved,
        CASE WHEN usable_until>? THEN available-reserved ELSE 0 END AS sellable,usable_until
        FROM inventory_batches ORDER BY usable_until DESC LIMIT 100`, nowSeconds()).all();
      const checkoutStock = instant ? (await statement(db, "SELECT product_id,available FROM checkout_stock ORDER BY product_id").all()).results : undefined;
      return json({ batches: results, checkoutStock });
    }
    if (post && route === "admin/inventory") {
      const { body: { id, productId, available, usableUntil } } = await getBody(request);
      if (typeof id !== "string" || !internalId.test(id) || !productIds.some(value => value === productId) ||
        typeof available !== "number" || !Number.isSafeInteger(available) || available < 0 ||
        typeof usableUntil !== "number" || !Number.isSafeInteger(usableUntil) || usableUntil <= nowSeconds()) return bad();
      const result = await statement(db, `INSERT INTO inventory_batches (id,product_id,available,usable_until) VALUES (?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET available=excluded.available,usable_until=excluded.usable_until
        WHERE inventory_batches.product_id=excluded.product_id AND inventory_batches.reserved<=excluded.available
        AND (inventory_batches.reserved=0 OR inventory_batches.usable_until<=excluded.usable_until)`,
      id, String(productId), available, usableUntil).run();
      return result.meta.changes === 1 ? json({ updated: true }) : conflict();
    }
    if (post && route === "admin/release-expired-quotes") {
      const now = nowSeconds();
      // Once a provider order may exist, staff must reconcile it before releasing capacity.
      const eligible = "expires_at<=? AND approved_at IS NOT NULL AND NOT EXISTS (SELECT 1 FROM orders WHERE quote_id=quotes.id)";
      await db.batch([
        statement(db, "DELETE FROM commerce_rate_limits WHERE minute<?", Math.floor(now / 60) - 10),
        statement(db, "DELETE FROM checkout_requests WHERE quote_id IS NULL AND expires_at<?", now - 86400),
        ...(instant ? [releaseUnusedCheckoutStock(db, now)] : []),
        statement(db, `DELETE FROM reservations WHERE quote_id IN (SELECT id FROM quotes WHERE ${eligible})`, now),
        statement(db, `UPDATE quotes SET approved_at=NULL, run_id=NULL WHERE ${eligible}`, now),
        audit(db, "staff", "expired_quote_capacity_released", "quotes")
      ]);
      return json({ ok: true });
    }
    if (request.method === "GET" && route === "admin/reconciliation") {
      const [orders, subscriptions, jobs] = await Promise.all([
        db.prepare(`SELECT o.id,o.provider_order_id,o.total_paise,o.payment_status,o.fulfilment_status,
          COALESCE(q.method,'delivery') AS fulfilment_method,q.service_date,q.handover_at,q.product_id,q.phone,q.address,q.pin FROM orders o
          LEFT JOIN checkout_requests q ON q.quote_id=o.quote_id ORDER BY o.rowid DESC LIMIT 100`).all(),
        db.prepare(`SELECT s.id,s.provider_subscription_id,s.agreed_paise,s.mandate_status,
          a.pin,a.address,q.contact_phone,q.contact_name,q.map_location,s.plan_id,q.cycle_count
          FROM subscriptions s LEFT JOIN subscription_checkouts q ON q.subscription_id=s.id
          LEFT JOIN customer_addresses a ON a.id=s.address_id ORDER BY s.rowid DESC LIMIT 100`).all(),
        db.prepare("SELECT id,status,attempts FROM sync_jobs WHERE status!='COMPLETE' ORDER BY next_attempt_at LIMIT 100").all()
      ]);
      return json({ orders: orders.results, subscriptions: subscriptions.results, syncJobs: jobs.results });
    }
    return json({ error: "Not found." }, 404);
  }

  const checkoutToken = token(request);
  const guestRoutes = ["checkout/guest-request", "checkout/guest-status", "checkout/create-order", "checkout/verify"];
  const hash = post && checkoutToken && guestRoutes.includes(route) ? await accessHash(checkoutToken) : null;
  const guest = hash ? await guestByHash(db, hash) : null;
  if (post && route === "checkout/guest-request") {
    if (env.CHECKOUT_ENABLED !== "true" || !env.COMMERCE_ADMIN_TOKEN_HASH) return manual();
    if (!hash) return unauthorized();
    paymentConfig(env);
    const { body } = await getBody(request);
    if (!instant && (typeof body.pinCode !== "string" || !pinPattern.test(body.pinCode))) return manual();
    const submitted = await submitGuest(db, env, body, hash, instant);
    if (submitted.status === 201 && env.RAZORPAY_MODE === "live") {
      const request = await guestByHash(db, hash);
      if (request && body.analyticsClient) await storeCheckoutAttribution(db, env, request.id, body.analyticsClient).catch(() => {});
      if (request && env.FULFILMENT_OPERATIONS_ENABLED === "true" && body.whatsappUpdates === true) {
        await statement(db,"INSERT OR IGNORE INTO checkout_messaging_consent(request_id) VALUES (?)",request.id).run();
      }
    }
    if (instant && submitted.status === 201) {
      const request = await guestByHash(db, hash);
      if (!request) return conflict();
      const reserved = await reserveGuestCheckout(db, request);
      if (!reserved) return json({ error: "This pack is sold out. Choose another pack." }, 409);
      return json({ ...await guestStatus(db, reserved), mode: env.RAZORPAY_MODE ?? "test", instant: true }, 201);
    }
    return json({ ...submitted.data, mode: env.RAZORPAY_MODE ?? "test" }, submitted.status);
  }
  if (post && route === "checkout/guest-status") {
    if (!guest) return unauthorized();
    const { body: { refreshPayment, analyticsConsent, confirmationPage, purchaseAcknowledged } } = await getBody(request);
    if (refreshPayment === true && guest.quote_id) {
      const order = await statement(db, "SELECT * FROM orders WHERE quote_id=?", guest.quote_id).first<Order>();
      if (order?.provider_order_id && !["CAPTURED", "PARTIALLY_REFUNDED", "REFUNDED"].includes(order.payment_status)) {
        const config = razorpayConfig(env);
        const payments = await razorpay<{ items: ProviderPayment[] }>(config, `orders/${order.provider_order_id}/payments`);
        const matches = payments.items.filter(payment => payment.order_id === order.provider_order_id &&
          payment.currency === "INR" && payment.amount === order.total_paise && /^pay_[A-Za-z0-9]+$/.test(payment.id));
        const payment = matches.find(candidate => candidate.captured) ?? matches.find(candidate => candidate.status === "authorized");
        if (payment) await reconcileOrder(db, order, payment);
        else if (matches.length && matches.every(candidate => candidate.status === "failed")) await reconcileOrder(db, order, matches[0]);
      }
    }
    if (instant && env.CHECKOUT_ENABLED === "true" && !guest.quote_id) {
      paymentConfig(env);
      const reserved = await reserveGuestCheckout(db, guest);
      if (!reserved) return json({ ...await guestStatus(db, guest), state: "sold_out", mode: env.RAZORPAY_MODE ?? "test", instant: true });
      return json({ ...await guestStatus(db, reserved), mode: env.RAZORPAY_MODE ?? "test", instant: true });
    }
    const status = await guestStatus(db, guest);
    const paidOrder = status.paymentStatus === "CAPTURED" && analyticsConsent === true && env.RAZORPAY_MODE === "live" && guest.quote_id &&
      (confirmationPage === true || !await hasServerMeasurement(db, env, guest.id))
      ? await statement(db, "SELECT id FROM orders WHERE quote_id=?", guest.quote_id).first<{ id: string }>() : null;
    if (paidOrder && confirmationPage === true && purchaseAcknowledged === true) {
      await acknowledgeBrowserPurchase(db, paidOrder.id);
    }
    const purchase = paidOrder && purchaseAcknowledged !== true
      ? await claimOrderBrowserPurchase(db, paidOrder.id, confirmationPage === true).catch(() => undefined) : undefined;
    const collection = confirmationPage === true && status.paymentStatus === "CAPTURED" && !status.fulfilmentReview &&
      (status.method === "pickup" || status.method === "courier");
    const pickupMap = collection && /^https:\/\/maps\.app\.goo\.gl\/[A-Za-z0-9]+$/.test(env.PICKUP_MAP_URL ?? "")
      ? env.PICKUP_MAP_URL : undefined;
    return json({ ...status, purchase, ...(pickupMap ? { pickupMap, pickupAddress: env.PICKUP_ADDRESS?.trim() } : {}),
      receiptByEmail: status.paymentStatus === "CAPTURED" && env.RAZORPAY_MODE === "live" &&
        confirmationPage === true && Boolean(guestPrice(guest).checkoutContact?.email),
      mode: env.RAZORPAY_MODE ?? "test", ...(instant ? { instant: true } : {}) });
  }
  const customer = guest
    ? guest.quote_id && await statement(db, "SELECT id FROM customers WHERE id=(SELECT customer_id FROM quotes WHERE id=?)", guest.quote_id)
      .first<{ id: string }>()
    : await requireCustomer(db, request);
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
    const guestQuote = await guestById(db, body.quoteId);
    if ((guest || guestQuote) && (!guest || guest.quote_id !== body.quoteId || guest.id !== guestQuote?.id)) return unauthorized();
    const config = paymentConfig(env);
    const quote = await statement(db, "SELECT * FROM quotes WHERE id=? AND customer_id=?", body.quoteId, customer.id).first<Quote>();
    if (!quote?.approved_at || quote.expires_at <= nowSeconds()) return conflict();
    const items = JSON.parse(quote.items) as { productId: string; quantity: number; unitPricePaise: number }[];
    const method = guest?.method ?? "delivery";
    const amount = guestTotals(quote.subtotal_paise, quote.delivery_paise, method).totalPaise;
    if (!Number.isSafeInteger(amount) || amount < 100) return bad();
    const currentQuote = calculateQuote(await readPricing(env), quote.pin, items, Boolean(guest && instant && method !== "delivery"));
    const savedPrice = guest ? guestPrice(guest) : undefined;
    // Existing checkout requests were quoted with a milk-only coupon.
    const current = currentQuote && applyGuestCoupon(currentQuote, (savedPrice?.discountPaise ?? 0) > 0,
      savedPrice?.deliveryDiscountPaise !== undefined);
    if (!current || guestTotals(current.subtotalPaise, current.deliveryFeePaise, method).totalPaise !== amount ||
        current.items.some((item,index) => item.unitPricePaise !== items[index].unitPricePaise)) {
      return json({ error: "Pricing changed. Please request and approve a new quote." }, 409);
    }
    const contact = savedPrice?.checkoutContact;
    const checkoutContact = guest && contact?.email ? { name: contact.name, email: contact.email, contact: guest.phone } : undefined;
    const order = await statement(db, "SELECT * FROM orders WHERE quote_id=?", quote.id).first<Order>();
    if (["CAPTURED", "PARTIALLY_REFUNDED", "REFUNDED"].includes(order?.payment_status ?? "")) return conflict();
    if (order?.provider_order_id) return json({ orderId: order.id, providerOrderId: order.provider_order_id, keyId: config.keyId, amount: order.total_paise, currency: "INR", checkoutContact });
    const orderId = crypto.randomUUID();
    const syncGuestOrder = guest && config.mode === "live" && env.FULFILMENT_OPERATIONS_ENABLED === "true";
    try {
      await db.batch([
        statement(db, `INSERT INTO orders (id,quote_id,customer_id,total_paise,payment_status,fulfilment_status)
          SELECT ?,id,customer_id,?,'PROCESSING','AWAITING_PAYMENT' FROM quotes
          WHERE id=? AND customer_id=? AND expires_at>? AND approved_at IS NOT NULL`, orderId, amount, quote.id, customer.id, nowSeconds()),
        ...items.map(item => statement(db, "INSERT INTO order_items VALUES (?,?,?,?)", orderId, item.productId, item.quantity, item.unitPricePaise)),
        ...items.map(item => syncJob(db, "order_items", `${orderId}:${item.productId}`)),
        ...(customer.id.startsWith("guest-") ? [] : [syncJob(db, "customer", customer.id)]),
        ...(syncGuestOrder ? [syncJob(db, "order", orderId)] : []),
        audit(db, customer.id, "order_creation_started", orderId)
      ]);
    } catch {
      return conflict();
    }
    // A timeout leaves the local order for staff reconciliation. Repeating the POST cannot create a second provider order.
    const provider = await razorpay<{ id: string; amount: number; currency: string }>(config, "orders", {
      amount, currency: "INR", receipt: orderId, notes: {
        hhb_order_id: orderId, fulfilment: method, ...(guest ? { sku: guest.product_id, quantity: String(items[0].quantity) } : {})
      }
    });
    if (!/^order_[A-Za-z0-9]+$/.test(provider.id) || provider.amount !== amount || provider.currency !== "INR") throw new Error("Provider order mismatch");
    await db.batch([
      statement(db, "UPDATE orders SET provider_order_id=? WHERE id=?", provider.id, orderId),
      ...(syncGuestOrder ? [syncJob(db, "order", orderId)] : []),
      audit(db, customer.id, "order_created", orderId)
    ]);
    return json({ orderId, providerOrderId: provider.id, keyId: config.keyId, amount, currency: "INR", checkoutContact }, 201);
  }

  if (route === "checkout/verify") {
    const { body } = await getBody(request);
    if (typeof body.orderId !== "string" || !internalId.test(body.orderId) ||
        typeof body.razorpay_payment_id !== "string" || !/^pay_[A-Za-z0-9]+$/.test(body.razorpay_payment_id) ||
        typeof body.razorpay_order_id !== "string" || !/^order_[A-Za-z0-9]+$/.test(body.razorpay_order_id) ||
        typeof body.razorpay_signature !== "string" || !/^[a-f0-9]{64}$/i.test(body.razorpay_signature)) return bad();
    const config = razorpayConfig(env);
    const order = await statement(db, "SELECT * FROM orders WHERE id=? AND customer_id=? AND (? IS NULL OR quote_id=?)",
      body.orderId, customer.id, guest?.quote_id ?? null, guest?.quote_id ?? null).first<Order>();
    if (!order?.provider_order_id) return unauthorized();
    if (body.razorpay_order_id !== order.provider_order_id ||
        !await verifySignature(config.secret, `${order.provider_order_id}|${body.razorpay_payment_id}`, body.razorpay_signature)) {
      return json({ error: "Payment signature could not be verified." }, 400);
    }
    const payment = await razorpay<ProviderPayment>(config, `payments/${body.razorpay_payment_id}`);
    if (payment.id !== body.razorpay_payment_id) return unauthorized();
    const status = await reconcileOrder(db, order, payment);
    const paymentType = providerPaymentMethod(payment);
    const purchase = status === "CAPTURED" && config.mode === "live" && body.analyticsConsent === true &&
      (!guest || !await hasServerMeasurement(db, env, guest.id))
      ? await claimOrderBrowserPurchase(db, order.id).catch(() => undefined) : undefined;
    const final = status === "CAPTURED" ? await statement(db, "SELECT fulfilment_status FROM orders WHERE id=?", order.id).first<Order>() : null;
    return json({ status, purchase: purchase ? { ...purchase, payment_type: paymentType } : undefined, paymentType, fulfilmentReview: final?.fulfilment_status === "REQUESTED" || undefined });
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

export async function onRequest(context: { request: Request; env: Env; waitUntil?: (promise: Promise<unknown>) => void }) {
  const { request, env } = context;
  try {
    const response = await handle(request, env);
    if (response.ok && env.COMMERCE_DB && env.RAZORPAY_MODE === "live" && context.waitUntil &&
        /^\/api\/(webhooks\/razorpay|checkout\/(verify|guest-status)|subscription-checkout\/(verify|status))$/.test(new URL(request.url).pathname)) {
      context.waitUntil(deliverCheckoutConversions(env.COMMERCE_DB, env, 60).catch(() => {}));
    }
    return response;
  } catch (error) {
    if (error instanceof InvalidBody) return bad();
    if (error instanceof RazorpayApiError) {
      return json({ error: error.status === 401 ? "Payment provider authentication unavailable." : "Razorpay is temporarily unavailable." }, error.status);
    }
    return manual();
  }
}
