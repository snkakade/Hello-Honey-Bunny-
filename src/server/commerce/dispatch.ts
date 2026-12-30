import { accessHash, capturedPayment, providerPaymentMethod, razorpay, razorpayConfig, verifySignature, type ProviderPayment } from "./razorpay";
import { nowSeconds, statement, syncDispatchException, syncJob, type CommerceDb } from "./store";

export type DispatchEnv = {
  ORDER_STATUS_SECRET?: string;
  PICKUP_MAP_URL?: string;
  PICKUP_ADDRESS?: string;
  GOOGLE_SHEETS_OPERATIONS_ID?: string;
};

export const dispatchOrderQuery = `SELECT o.id, o.total_paise, o.provider_order_id, o.payment_status, o.fulfilment_status,
  q.id AS request_id, q.phone, q.address, q.method, q.service_date, q.handover_at, q.product_id,
  w.owner, w.stage, w.customer_notified_at, w.updated_at, quote.pricing_version, quote.delivery_paise,
  EXISTS(SELECT 1 FROM fulfilment_exceptions e WHERE e.reference=o.id AND e.kind='Refund review' AND e.state='OPEN') AS refund_review_open,
  CASE WHEN json_valid(q.snapshot) THEN json_extract(q.snapshot,'$.checkoutContact.submittedAt') END AS placed_at,
  (SELECT MIN(a.created_at) FROM dispatch_actions a
    WHERE a.order_id=o.id AND a.kind='DELIVERED' AND a.result='Applied') AS delivered_at,
  (SELECT MIN(p.captured_at) FROM payments p WHERE p.order_id=o.id) AS paid_at
  FROM orders o JOIN quotes quote ON quote.id=o.quote_id
  LEFT JOIN checkout_requests q ON q.quote_id=o.quote_id
  LEFT JOIN fulfilment_work w ON w.order_id=o.id`;

type DispatchOrder = {
  id: string; total_paise: number; provider_order_id: string | null; payment_status: string; fulfilment_status: string;
  request_id: string | null; phone: string | null; address: string | null;
  method: string | null; service_date: string | null; handover_at: number | null;
  product_id: string | null; owner: string | null; stage: string | null;
  customer_notified_at: number | null; refund_review_open: number; paid_at: number | null;
  pricing_version: string; delivery_paise: number; placed_at: number | null; delivered_at: number | null; updated_at: number | null;
};

const stages: Record<string, { from: string[]; stage: string; status: string }> = {
  PACKED: { from: ["WAITING"], stage: "PACKED", status: "CONFIRMED" },
  READY: { from: ["PACKED"], stage: "READY", status: "CONFIRMED" },
  DISPATCHED: { from: ["PACKED"], stage: "DISPATCHED", status: "OUT_FOR_DELIVERY" },
  DELIVERED: { from: ["READY", "DISPATCHED"], stage: "DELIVERED", status: "DELIVERED" },
  FAILED: { from: ["READY", "DISPATCHED"], stage: "FAILED", status: "FAILED_DELIVERY" }
};
const orderKey = /^[a-zA-Z0-9_-]{8,80}$/;

export function dispatchOrder(db: CommerceDb, reference: string) {
  return statement(db, dispatchOrderQuery + " WHERE o.id=? OR q.id=?", reference, reference).first<DispatchOrder>();
}

export function dispatchTiming(order: DispatchOrder) {
  const serverNow = nowSeconds();
  const placedAt = order.placed_at;
  const fromPlacement = typeof placedAt === "number" && Number.isSafeInteger(placedAt) && placedAt > 0 && placedAt <= serverNow;
  const endStatus = order.fulfilment_status === "DELIVERED" ? "delivered"
    : order.fulfilment_status === "CANCELLED" ? "cancelled" : null;
  return {
    startedAt: fromPlacement ? placedAt : order.paid_at,
    startedFrom: fromPlacement ? "order" : "payment",
    endedAt: endStatus === "delivered" ? order.delivered_at ?? order.updated_at : endStatus ? order.updated_at : null,
    endStatus,
    serverNow
  };
}

export async function dispatchOrderPayment(db: CommerceDb, order: DispatchOrder, env: Parameters<typeof razorpayConfig>[0]) {
  const payment = await statement(db, `SELECT p.id, p.amount_paise, p.captured_at, m.method
    FROM payments p LEFT JOIN payment_methods m ON p.id=m.payment_id
    WHERE p.order_id=? AND p.amount_paise=? ORDER BY p.captured_at, p.id LIMIT 1`,
    order.id, order.total_paise).first<{ id: string; amount_paise: number; captured_at: number; method: string | null }>();
  if (!payment) return null;
  if (!payment.method && order.provider_order_id && /^pay_[A-Za-z0-9]+$/.test(payment.id)) {
    try {
      const verified = await razorpay<ProviderPayment>(razorpayConfig(env), `payments/${payment.id}`, undefined, 2000);
      const method = providerPaymentMethod(verified);
      if (method && verified.id === payment.id && capturedPayment(verified, order.provider_order_id, payment.amount_paise)) {
        payment.method = method;
        await statement(db, "INSERT OR IGNORE INTO payment_methods (payment_id,method) VALUES (?,?)", payment.id, method).run();
      }
    } catch {
      // Keep packing and contact details usable if the provider is temporarily unavailable.
    }
  }
  return payment;
}

async function statusSignature(secret: string, value: string) {
  const encode = (text: string) => new TextEncoder().encode(text);
  const key = await crypto.subtle.importKey("raw", encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const bytes = await crypto.subtle.sign("HMAC", key, encode(value));
  return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, "0")).join("");
}

export const dispatchStaff = { SK: "Shrey Kakade", MW: "Manas Wagh", KS: "Kaustubh Shelar" } as const;
const dispatchCookie = "__Host-hhb_dispatch";
const dispatchSessionSeconds = 4 * 3600;

export function isDispatchStaff(value: unknown): value is keyof typeof dispatchStaff {
  return typeof value === "string" && Object.hasOwn(dispatchStaff, value);
}

export function dispatchCredentials(config: string | undefined) {
  try {
    const settings = JSON.parse(config ?? "null") as Record<string, unknown> | null;
    const { secret, SK, MW, KS } = settings ?? {};
    const isDigest = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
    if (!isDigest(secret) || !isDigest(SK) || !isDigest(MW) || !isDigest(KS)) return null;
    const hashes = { SK, MW, KS };
    // Including the verifier set invalidates existing sessions on a credential rotation.
    return { secret, hashes, sessionSecret: `${secret}:${SK}:${MW}:${KS}` };
  } catch {
    return null;
  }
}

export async function allowDispatchLogin(db: CommerceDb, actor: keyof typeof dispatchStaff, ip: string) {
  const bucket = Math.floor(nowSeconds() / 600) * 10;
  const count = (key: string) => statement(db,
    `INSERT INTO commerce_rate_limits VALUES (?,?,1)
     ON CONFLICT(bucket_key,minute) DO UPDATE SET requests=requests+1 RETURNING requests`,
    key, bucket).first<{ requests: number }>();
  const network = await count(`dispatch:ip:${actor}:${await accessHash(ip)}`);
  if (!network || network.requests > 5) return false;
  const account = await count(`dispatch:staff:${actor}`);
  return !!account && account.requests <= 20;
}

function dispatchCookieHeader(value: string, age: number) {
  return `${dispatchCookie}=${value}; Max-Age=${age}; Path=/; Secure; HttpOnly; SameSite=Strict`;
}

export function clearDispatchSession() {
  return dispatchCookieHeader("", 0);
}

export async function createDispatchSession(secret: string, actor: keyof typeof dispatchStaff) {
  const session = `${actor}.${nowSeconds() + dispatchSessionSeconds}`;
  const signature = await statusSignature(secret, `dispatch-session:${session}`);
  return dispatchCookieHeader(`${session}.${signature}`, dispatchSessionSeconds);
}

export async function dispatchSessionActor(request: Request, secret: string | undefined) {
  if (!secret) return null;
  const cookie = request.headers.get("cookie")?.split(";").map(part => part.trim())
    .find(part => part.startsWith(`${dispatchCookie}=`))?.slice(dispatchCookie.length + 1);
  const [actor, expiry, signature, extra] = cookie?.split(".") ?? [];
  if (!isDispatchStaff(actor) || !/^\d{10}$/.test(expiry ?? "") || Number(expiry) <= nowSeconds() || extra !== undefined) return null;
  return await verifySignature(secret, `dispatch-session:${actor}.${expiry}`, signature) ? actor : null;
}

export async function orderStatusToken(env: DispatchEnv, id: string) {
  if ((env.ORDER_STATUS_SECRET?.length ?? 0) < 32) return null;
  const value = `${id}.${nowSeconds() + 30 * 86400}`;
  return `${value}.${await statusSignature(env.ORDER_STATUS_SECRET!, value)}`;
}

export async function tokenOrder(db: CommerceDb, env: DispatchEnv, token: unknown) {
  if (typeof token !== "string" || (env.ORDER_STATUS_SECRET?.length ?? 0) < 32) return null;
  const [id, expiry, signature, extra] = token.split(".");
  if (extra !== undefined || !orderKey.test(id) || !/^\d{10}$/.test(expiry ?? "") ||
    Number(expiry) < nowSeconds() || !/^[a-f0-9]{64}$/.test(signature ?? "")) return null;
  return await verifySignature(env.ORDER_STATUS_SECRET!, `${id}.${expiry}`, signature) ? dispatchOrder(db, id) : null;
}

export function publicOrder(order: DispatchOrder, env: DispatchEnv) {
  const pickup = order.method === "pickup" || order.method === "courier";
  const ready = order.payment_status === "CAPTURED" && order.stage === "READY" && pickup;
  const map = ready && /^https:\/\/maps\.app\.goo\.gl\/[A-Za-z0-9]+$/.test(env.PICKUP_MAP_URL ?? "") ? env.PICKUP_MAP_URL : undefined;
  return {
    reference: order.request_id ?? order.id, amountPaise: order.total_paise, method: order.method,
    payment: order.payment_status, fulfilment: order.fulfilment_status, stage: order.stage,
    serviceDate: order.service_date, handoverAt: order.handover_at, pickupMap: map
  };
}

export function dispatchMessage(order: DispatchOrder, env: DispatchEnv, invoice?: {
  firstName?: string; placedAt?: number; items: { productId: string; packMl: number | null; quantity: number }[];
  payment: { id: string | null; captured_at: number; amount_paise: number } | null;
}) {
  const details = publicOrder(order, env);
  const collection = details.method === "pickup" || details.method === "courier";
  const porter = details.method === "courier";
  const now = nowSeconds();
  let confirmedTime = "";
  if (details.handoverAt && details.handoverAt > now && ["WAITING", "PACKED", "READY"].includes(details.stage ?? "") &&
      details.payment === "CAPTURED" && details.fulfilment !== "REQUESTED") {
    const indiaDay = (seconds: number) => Math.floor((seconds + 19800) / 86400);
    const dayDifference = indiaDay(details.handoverAt) - indiaDay(now);
    const localTime = { timeZone: "Asia/Kolkata" } as const;
    const day = dayDifference === 0 ? "today" : dayDifference === 1 ? "tomorrow"
      : new Intl.DateTimeFormat("en-IN", { ...localTime, weekday: "short", day: "numeric", month: "long" }).format(details.handoverAt * 1000);
    const time = new Intl.DateTimeFormat("en-IN", { ...localTime, hour: "numeric", minute: "2-digit" }).format(details.handoverAt * 1000);
    confirmedTime = `${day} at ${time}`;
  }
  const update = details.payment === "REFUNDED" ? "We’ve issued a full refund for your order."
    : details.payment === "PARTIALLY_REFUNDED" ? "We’ve issued a partial refund for your order."
    : details.fulfilment === "CANCELLED" ? "Your order has been cancelled."
    : details.fulfilment === "REQUESTED" ? "Thanks for your order! We’re checking availability and will be in touch shortly."
    : details.stage === "READY" ? porter
      ? "Your milk is ready for your Porter to collect. Please share the pickup location with your driver."
      : "Your milk is ready for pickup. We’ll see you soon!"
    : details.stage === "DISPATCHED" ? "Your milk is on its way. Please keep your phone nearby in case the driver needs to reach you."
    : details.stage === "DELIVERED" ? "Your milk has been handed over. Thanks for ordering from us!"
    : details.stage === "FAILED" ? "We couldn’t complete your handover. Please reply so we can arrange the next step."
    : confirmedTime ? `Thanks for your order! Your ${collection ? "pickup" : "delivery"} is scheduled.`
    : `Thanks for your order! We’ll be in touch shortly to confirm your ${collection ? "pickup" : "delivery"} time.`;
  const orderDate = invoice?.placedAt || invoice?.payment?.captured_at;
  const formattedDate = orderDate ? new Intl.DateTimeFormat("en-IN", {
    day: "numeric", month: "long", year: "numeric", timeZone: "Asia/Kolkata"
  }).format(orderDate * 1000) : "";
  const invoiceLines = invoice?.payment ? [
    formattedDate ? `Here’s your payment summary for the order you placed on ${formattedDate}.` : "Here’s your payment summary.",
    ...invoice.items.map(item => `🥛 ${item.quantity} × ${item.packMl === 500 ? "Fresh goat milk (500 ml)"
      : item.packMl === 1000 ? "Fresh goat milk (1 litre)" : item.productId}`),
    `💸 Total paid: ${new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR", maximumFractionDigits: 2 }).format(invoice.payment.amount_paise / 100)}`,
    ...(invoice.payment.id ? [`Payment reference: ${invoice.payment.id}`] : [])
  ].join("\n") : "";
  const body = [
    invoice?.firstName ? `Hi ${invoice.firstName}! Thanks for ordering from Hello Honey Bunny 🐐` : "Hi! Thanks for ordering from Hello Honey Bunny 🐐",
    invoiceLines,
    update,
    [confirmedTime ? `${collection ? "🛵 Pickup" : "🚛 Delivery"} time: ${confirmedTime}` : "",
      details.pickupMap ? "📍 Pickup location: Kakade’s" : "",
      details.pickupMap ? env.PICKUP_ADDRESS?.trim() : "",
      details.pickupMap].filter(Boolean).join("\n"),
    invoiceLines ? "Questions about your bill? Just reply here." : "Need anything? Just reply here.",
    details.payment === "CAPTURED" && details.stage !== "FAILED" && details.fulfilment !== "CANCELLED"
      ? "Ready to order more fresh goat milk? Visit our online store.\nhttps://hellohoneybunny.com/try-fresh-goat-milk-in-pune\n\nNeed help ordering? Just send us a “Hi” here on WhatsApp."
      : ""
  ].filter(Boolean).join("\n\n");
  return { body, recipient: order.phone, details };
}

export async function applyDispatchAction(db: CommerceDb, reference: string, action: string, actor: string, note: string, key?: string) {
  if (!orderKey.test(reference) || !/^[\p{L}\p{N} ._-]{2,40}$/u.test(actor) || note.length > 160) return "Check the reference, staff initials and notes.";
  const order = await dispatchOrder(db, reference);
  if (!order?.stage) return "Paid order unavailable.";
  const actionId = key ?? crypto.randomUUID();
  const previous = await statement(db, "SELECT result FROM dispatch_actions WHERE action_id=?", actionId).first<{ result: string }>();
  if (previous) return previous.result;
  const now = nowSeconds();
  let change;
  let retrySchedule: { day: string; timestamp: number } | undefined;
  const beforeChange = [];
  if (action === "CLAIM") {
    if (order.owner) return order.owner === actor ? "Applied" : "Assigned to another staff member.";
    change = statement(db, "UPDATE fulfilment_work SET owner=?,claimed_at=?,updated_at=? WHERE order_id=? AND owner IS NULL",
      actor, now, now, order.id);
  } else {
    if (order.owner !== actor) return "Choose Take this order before making updates.";
    if (order.refund_review_open && (action === "SCHEDULE" || action === "CONFIRM_STOCK" || (Object.hasOwn(stages, action) && action !== "FAILED"))) {
      return "Resolve the refund review before continuing fulfilment.";
    }
    if (action === "CUSTOMER_NOTIFIED") {
      change = statement(db, `UPDATE fulfilment_work SET customer_notified_at=?,updated_at=CASE
        WHEN EXISTS(SELECT 1 FROM orders WHERE id=fulfilment_work.order_id AND fulfilment_status IN ('DELIVERED','CANCELLED'))
        THEN updated_at ELSE ? END WHERE order_id=?`, now, now, order.id);
    } else if (action === "CONFIRM_STOCK") {
      if (order.pricing_version !== "offline-staff" || order.fulfilment_status !== "REQUESTED" || order.payment_status !== "CAPTURED") {
        return "This order does not need an offline stock check.";
      }
      beforeChange.push(statement(db, `INSERT OR IGNORE INTO checkout_stock_holds (quote_id,product_id)
        SELECT o.quote_id,i.product_id FROM orders o JOIN fulfilment_work w ON w.order_id=o.id
        JOIN order_items i ON i.order_id=o.id JOIN checkout_stock s ON s.product_id=i.product_id
        WHERE o.id=? AND w.owner=? AND o.fulfilment_status='REQUESTED' AND o.payment_status='CAPTURED'
        AND s.available>=i.quantity AND NOT EXISTS (SELECT 1 FROM checkout_stock_holds h WHERE h.quote_id=o.quote_id)`, order.id, actor));
      change = statement(db, `UPDATE orders SET fulfilment_status='CONFIRMED' WHERE id=? AND fulfilment_status='REQUESTED'
        AND payment_status='CAPTURED' AND EXISTS (SELECT 1 FROM fulfilment_work WHERE order_id=? AND owner=?)
        AND EXISTS (SELECT 1 FROM checkout_stock_holds WHERE quote_id=orders.quote_id)`, order.id, order.id, actor);
    } else if (action === "SCHEDULE" || action === "RETRY_HANDOVER") {
      const [day,time] = note.trim().split(" ");
      const timestamp = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(note.trim()) ? Date.parse(`${day}T${time}:00+05:30`) / 1000 : NaN;
      if (!Number.isSafeInteger(timestamp) || timestamp <= now ||
        new Date((timestamp + 19800) * 1000).toISOString().slice(0,16) !== `${day}T${time}`) return "Choose a handover date and time in the future.";
      if (action === "RETRY_HANDOVER") {
        retrySchedule = { day, timestamp };
        change = statement(db, `UPDATE orders SET fulfilment_status='CONFIRMED'
          WHERE id=? AND fulfilment_status='FAILED_DELIVERY' AND payment_status='CAPTURED'
          AND EXISTS (SELECT 1 FROM fulfilment_work WHERE order_id=orders.id AND owner=? AND stage='FAILED' AND customer_notified_at IS NOT NULL)
          AND EXISTS (SELECT 1 FROM checkout_requests WHERE quote_id=orders.quote_id)
          AND NOT EXISTS (SELECT 1 FROM fulfilment_exceptions WHERE reference=orders.id AND kind='Refund review' AND state='OPEN')`, order.id, actor);
      } else change = statement(db,`UPDATE checkout_requests SET service_date=?,handover_at=?
        WHERE quote_id=(SELECT o.quote_id FROM orders o JOIN fulfilment_work w ON w.order_id=o.id
        WHERE o.id=? AND o.payment_status='CAPTURED' AND o.fulfilment_status='CONFIRMED' AND w.owner=?
        AND w.stage IN ('WAITING','PACKED'))`,day,timestamp,order.id,actor);
    } else if (action === "REFUND_REVIEW") {
      if (order.refund_review_open) return "Applied";
      if (!["CAPTURED", "PARTIALLY_REFUNDED"].includes(order.payment_status)) return "There is no payment left to review.";
      change = statement(db, `INSERT INTO fulfilment_exceptions(reference,kind,state,created_at)
        SELECT o.id,'Refund review','OPEN',? FROM orders o JOIN fulfilment_work w ON w.order_id=o.id
        WHERE o.id=? AND w.owner=? AND o.payment_status IN ('CAPTURED','PARTIALLY_REFUNDED')
        ON CONFLICT(reference) DO UPDATE SET kind=excluded.kind,state=excluded.state,created_at=excluded.created_at
        WHERE fulfilment_exceptions.kind!='Refund review' OR fulfilment_exceptions.state!='OPEN'`, now, order.id, actor);
    } else if (action === "CANCEL_FULFILMENT") {
      if (order.fulfilment_status === "CANCELLED") return "Applied";
      change = statement(db, `UPDATE orders SET fulfilment_status='CANCELLED'
        WHERE id=? AND fulfilment_status='FAILED_DELIVERY' AND EXISTS(
          SELECT 1 FROM fulfilment_work WHERE order_id=orders.id AND owner=? AND stage='FAILED' AND customer_notified_at IS NOT NULL
        )`, order.id, actor);
    } else if (action === "RETURN_BOTTLES") {
      const bottles = Number(note);
      if (order.stage !== "DELIVERED" || !Number.isSafeInteger(bottles) || bottles < 1) return "Enter the number of returned bottles after handover.";
      change = statement(db, `INSERT OR IGNORE INTO bottle_credits(order_id,bottles,amount_paise)
        SELECT o.id,?,q.delivery_paise FROM orders o JOIN quotes q ON q.id=o.quote_id
        WHERE o.id=? AND o.payment_status='CAPTURED' AND ?=(SELECT SUM(quantity) FROM order_items WHERE order_id=o.id)
        AND q.delivery_paise>0 AND EXISTS(SELECT 1 FROM checkout_requests WHERE quote_id=q.id AND method='delivery'
          AND COALESCE(json_extract(snapshot,'$.offline.deliveryFeePaise'),q.delivery_paise)>0)`,
        bottles, order.id, bottles);
    } else {
      const transition = stages[action];
      if (!transition || !transition.from.includes(order.stage) || order.payment_status !== "CAPTURED" ||
        !["CONFIRMED","OUT_FOR_DELIVERY"].includes(order.fulfilment_status) ||
        (["READY","DISPATCHED"].includes(action) && !order.handover_at) ||
        (action === "READY" && order.method === "delivery") || (action === "DISPATCHED" && order.method !== "delivery") ||
        (action === "FAILED" && note.trim().length < 3)) return "This action is unavailable for the order’s current state.";
      change = statement(db, `UPDATE fulfilment_work SET stage=?,updated_at=?,note=?,
        customer_notified_at=CASE WHEN ?='FAILED' THEN NULL ELSE customer_notified_at END
        WHERE order_id=? AND owner=? AND stage=? AND EXISTS(SELECT 1 FROM orders WHERE id=? AND payment_status='CAPTURED'
        AND fulfilment_status IN ('CONFIRMED','OUT_FOR_DELIVERY'))`,
        transition.stage, now, note, transition.stage, order.id, actor, order.stage, order.id);
    }
  }
  const transition = stages[action];
  await db.batch([
    ...beforeChange,
    change,
    statement(db, "INSERT OR IGNORE INTO dispatch_actions(action_id,order_id,kind,actor,result) SELECT ?,?,?,?,'Applied' WHERE changes()>0",
      actionId, order.id, action, actor),
    ...(transition ? [statement(db, `UPDATE orders SET fulfilment_status=? WHERE id=?
      AND payment_status='CAPTURED' AND EXISTS(SELECT 1 FROM dispatch_actions WHERE action_id=?)`, transition.status, order.id, actionId)] : []),
    ...(retrySchedule ? [
      statement(db, `UPDATE checkout_requests SET service_date=?,handover_at=? WHERE id=?
        AND EXISTS (SELECT 1 FROM dispatch_actions WHERE action_id=?)`, retrySchedule.day, retrySchedule.timestamp, order.request_id, actionId),
      statement(db, `UPDATE fulfilment_work SET stage='PACKED',updated_at=?,note=NULL,customer_notified_at=NULL
        WHERE order_id=? AND EXISTS (SELECT 1 FROM dispatch_actions WHERE action_id=?)`, now, order.id, actionId),
      statement(db, `UPDATE fulfilment_exceptions SET state='RESOLVED' WHERE reference=? AND kind='Failed handover'
        AND EXISTS (SELECT 1 FROM dispatch_actions WHERE action_id=?)`, order.id, actionId)
    ] : []),
    ...(action === "CONFIRM_STOCK" ? [statement(db, `UPDATE fulfilment_work SET updated_at=?
      WHERE order_id=? AND EXISTS(SELECT 1 FROM dispatch_actions WHERE action_id=?)`, now, order.id, actionId),
      statement(db, `UPDATE fulfilment_exceptions SET state='RESOLVED'
      WHERE reference=? AND kind='Paid order needs stock review' AND EXISTS(SELECT 1 FROM dispatch_actions WHERE action_id=?)`, order.id, actionId)] : []),
    ...(action === "FAILED" ? [statement(db, `INSERT INTO fulfilment_exceptions(reference,kind,state,created_at)
      SELECT ?,'Failed handover','OPEN',? WHERE EXISTS(SELECT 1 FROM dispatch_actions WHERE action_id=?)
      ON CONFLICT(reference) DO UPDATE SET kind=excluded.kind,state=excluded.state,created_at=excluded.created_at
      WHERE fulfilment_exceptions.state='RESOLVED'`, order.id, now, actionId)] : []),
    ...(action === "CANCEL_FULFILMENT" ? [
      statement(db, `UPDATE fulfilment_work SET stage='STOPPED',updated_at=? WHERE order_id=?
        AND EXISTS(SELECT 1 FROM dispatch_actions WHERE action_id=?)`, now, order.id, actionId),
      statement(db, `UPDATE fulfilment_exceptions SET state='RESOLVED' WHERE reference=? AND kind='Failed handover'
        AND EXISTS(SELECT 1 FROM dispatch_actions WHERE action_id=?)`, order.id, actionId)
    ] : []),
    syncJob(db, "order", order.id),
    ...(["FAILED", "REFUND_REVIEW", "CANCEL_FULFILMENT", "RETRY_HANDOVER"].includes(action) ? [syncDispatchException(db, order.id)] : []),
    ...(action === "RETURN_BOTTLES" ? [statement(db, `INSERT OR IGNORE INTO sync_jobs(id,entity_type,entity_id,next_attempt_at)
      SELECT 'bottle_credit:'||order_id,'bottle_credit',order_id,? FROM bottle_credits WHERE order_id=?`, now, order.id)] : [])
  ]);
  const recorded = await statement(db, "SELECT result FROM dispatch_actions WHERE action_id=?", actionId).first<{ result: string }>();
  if (!recorded && action === "REFUND_REVIEW" && (await dispatchOrder(db, reference))?.refund_review_open) return "Applied";
  return recorded?.result ?? (action === "CONFIRM_STOCK" ? "Stock isn’t available yet, or the order changed. Refresh and check again."
    : "No change applied. Check the current order state or existing credit.");
}

export async function dispatchActionKey(row: number, cells: string[]) {
  return accessHash(JSON.stringify([row, ...cells]));
}
