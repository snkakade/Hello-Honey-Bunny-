import { trialDeliveryWindow, type SubscriptionFrequency } from "../../data/trial";
import { cycleDates } from "./fulfilment";
import { capturedPayment, providerPaymentMethod, razorpay, razorpayConfig, type ProviderPayment } from "./razorpay";
import { audit, nowSeconds, statement, syncDispatchException, syncJob, type CommerceDb, type Order } from "./store";

type Config = ReturnType<typeof razorpayConfig>;
export type Subscription = {
  id: string; customer_id: string; provider_subscription_id: string | null; agreed_paise: number;
  frequency: SubscriptionFrequency; provider_plan_id: string | null; mandate_status: string;
};
type ProviderSubscription = {
  id: string; plan_id: string; status: string;
};

type PaymentOrder = Pick<Order, "id" | "provider_order_id" | "total_paise">;

export async function reconcileOrder(db: CommerceDb, order: PaymentOrder, payment: ProviderPayment) {
  if (!order.provider_order_id || payment.order_id !== order.provider_order_id || payment.currency !== "INR" ||
      payment.amount !== order.total_paise) throw new Error("Order payment mismatch");
  if (capturedPayment(payment, order.provider_order_id, order.total_paise)) {
    const refunded = payment.amount_refunded ?? 0;
    if (!Number.isSafeInteger(refunded) || refunded < 0 || refunded > payment.amount) throw new Error("Invalid refund amount");
    const status = refunded === payment.amount ? "REFUNDED" : refunded > 0 ? "PARTIALLY_REFUNDED" : "CAPTURED";
    const method = providerPaymentMethod(payment);
    await db.batch([
      ...(status === "CAPTURED" ? [statement(db, `INSERT OR IGNORE INTO checkout_stock_holds (quote_id,product_id)
        SELECT r.quote_id,r.product_id FROM released_checkout_holds r
        JOIN orders o ON o.quote_id=r.quote_id JOIN checkout_stock s ON s.product_id=r.product_id JOIN quotes q ON q.id=r.quote_id
        WHERE o.id=? AND o.fulfilment_status='AWAITING_PAYMENT' AND s.available>=COALESCE(json_extract(q.items,'$[0].quantity'),1)
        AND NOT EXISTS (SELECT 1 FROM checkout_stock_holds WHERE quote_id=r.quote_id)`, order.id)] : []),
      statement(db, "INSERT OR IGNORE INTO payments (id,order_id,amount_paise,captured_at) VALUES (?,?,?,?)",
        payment.id, order.id, payment.amount, payment.created_at),
      ...(method ? [statement(db, "INSERT OR IGNORE INTO payment_methods (payment_id,method) VALUES (?,?)", payment.id, method)] : []),
      ...(status === "CAPTURED" && Number.isSafeInteger(payment.created_at) && payment.created_at > 0 ? [
        statement(db, `UPDATE checkout_requests SET service_date=CASE WHEN method='delivery' THEN ? ELSE ? END
          WHERE quote_id=(SELECT quote_id FROM orders WHERE id=?)
          AND EXISTS (SELECT 1 FROM checkout_stock_holds WHERE quote_id=checkout_requests.quote_id)
          AND EXISTS (SELECT 1 FROM orders WHERE id=? AND fulfilment_status='AWAITING_PAYMENT')`,
          trialDeliveryWindow(new Date(payment.created_at * 1000)).serviceDate, indiaDate(payment.created_at), order.id, order.id)
      ] : []),
      statement(db, `UPDATE orders SET payment_status=CASE
        WHEN payment_status='REFUNDED' OR (payment_status='PARTIALLY_REFUNDED' AND ?='CAPTURED') THEN payment_status ELSE ? END,
        fulfilment_status=CASE WHEN ?='CAPTURED' AND fulfilment_status='AWAITING_PAYMENT' THEN
          CASE WHEN EXISTS (SELECT 1 FROM released_checkout_holds WHERE quote_id=orders.quote_id)
            AND NOT EXISTS (SELECT 1 FROM checkout_stock_holds WHERE quote_id=orders.quote_id)
            THEN 'REQUESTED' ELSE 'CONFIRMED' END ELSE fulfilment_status END
        WHERE id=? AND EXISTS (SELECT 1 FROM payments WHERE id=? AND order_id=?)`,
      status, status, status, order.id, payment.id, order.id),
      ...(status === "REFUNDED" ? [
        statement(db, `UPDATE fulfilment_work SET stage='STOPPED',updated_at=?
          WHERE order_id=? AND stage IN ('FAILED','DISPATCHED')`, nowSeconds(), order.id),
        statement(db, `UPDATE orders SET fulfilment_status='CANCELLED' WHERE id=?
          AND fulfilment_status IN ('FAILED_DELIVERY','OUT_FOR_DELIVERY') AND payment_status='REFUNDED'`, order.id),
        statement(db, `UPDATE fulfilment_exceptions SET state='RESOLVED' WHERE reference=?
          AND kind IN ('Refund review','Failed handover','Paid order needs stock review')`, order.id),
        syncDispatchException(db, order.id)
      ] : []),
      syncJob(db, "payment", payment.id),
      syncJob(db, "order", order.id)
    ]);
    return status;
  }
  if (payment.status === "authorized" || payment.status === "failed") {
    await statement(db, `UPDATE orders SET payment_status=? WHERE id=? AND (payment_status IN ('UNPAID','PROCESSING','FAILED')
      OR (payment_status='AUTHORIZED' AND ?='AUTHORIZED'))`,
    payment.status.toUpperCase(), order.id, payment.status.toUpperCase()).run();
  }
  return (await statement(db, "SELECT payment_status FROM orders WHERE id=?", order.id).first<Order>())?.payment_status ?? "PROCESSING";
}

type Refund = { id: string; payment_id: string; currency: string; amount: number; status: string };

export async function checkRazorpayRefund(db: CommerceDb, config: Config, order: PaymentOrder, paymentId: string) {
  if (!order.provider_order_id || !/^pay_[a-zA-Z0-9]+$/.test(paymentId)) throw new Error("Invalid Razorpay payment");
  const [payment, refunds] = await Promise.all([
    razorpay<ProviderPayment>(config, `payments/${paymentId}`, undefined, 5000),
    razorpay<{ items: Refund[] }>(config, `payments/${paymentId}/refunds?count=100`, undefined, 5000)
  ]);
  if (payment.id !== paymentId || !capturedPayment(payment, order.provider_order_id, order.total_paise) ||
    !Array.isArray(refunds.items) || refunds.items.length >= 100) throw new Error("Could not verify payment and refunds");
  const seen = new Set<string>();
  for (const refund of refunds.items) {
    if (!/^rfnd_[a-zA-Z0-9]+$/.test(refund.id) || refund.payment_id !== paymentId || refund.currency !== "INR" ||
      !Number.isSafeInteger(refund.amount) || refund.amount < 1 || refund.amount > payment.amount || seen.has(refund.id)) {
      throw new Error("Refund details do not match the payment");
    }
    seen.add(refund.id);
  }
  const processed = refunds.items.filter(refund => refund.status === "processed");
  const refunded = processed.reduce((total, refund) => total + refund.amount, 0);
  if (refunded > payment.amount) throw new Error("Refund total exceeds the amount paid");
  if (refunded) {
    await reconcileOrder(db, order, { ...payment, amount_refunded: refunded });
    await db.batch(processed.flatMap(refund => [
      statement(db, `INSERT INTO refunds VALUES (?,?,?,?) ON CONFLICT(id) DO UPDATE SET status=excluded.status
        WHERE refunds.payment_id=excluded.payment_id AND refunds.amount_paise=excluded.amount_paise`,
        refund.id, paymentId, refund.amount, refund.status),
      syncJob(db, "refund", refund.id)
    ]));
  }
  if (refunded === payment.amount) return "refunded";
  if (refunds.items.some(refund => refund.status === "pending")) return "pending";
  if (refunds.items.some(refund => refund.status === "failed")) return "failed";
  return refunded ? "partial" : "none";
}

const selectSubscription = `SELECT s.id,s.customer_id,s.provider_subscription_id,s.agreed_paise,s.mandate_status,
 p.frequency,p.provider_plan_id FROM subscriptions s JOIN subscription_plans p ON p.id=s.plan_id`;

export function subscriptionBy(db: CommerceDb, id: string, provider = false) {
  return statement(db, `${selectSubscription} WHERE s.${provider ? "provider_subscription_id" : "id"}=?`, id).first<Subscription>();
}

export function verifySubscriptionProvider(config: Config, subscription: Subscription) {
  if (!subscription.provider_subscription_id) throw new Error("Subscription unavailable");
  return razorpay<ProviderSubscription>(config, `subscriptions/${encodeURIComponent(subscription.provider_subscription_id)}`);
}

type ProviderInvoice = {
  subscription_id?: string; payment_id?: string; amount: number; currency: string; status: string;
  billing_start?: number; billing_end?: number;
};
type InvoicedPayment = ProviderPayment & { invoice_id?: string };

export async function reconcileSubscriptionPayment(db: CommerceDb, config: Config, subscription: Subscription | null, paymentId: string,
  verifiedPayment?: InvoicedPayment) {
  const payment = verifiedPayment ?? await razorpay<InvoicedPayment>(config, `payments/${encodeURIComponent(paymentId)}`);
  const invoiceId = providerId(payment.invoice_id, "inv");
  if (payment.id !== paymentId || !invoiceId || payment.status !== "captured" || !payment.captured) return;
  const invoice = await razorpay<ProviderInvoice>(config, `invoices/${invoiceId}`);
  const providerSubscriptionId = providerId(invoice.subscription_id, "sub");
  if (!providerSubscriptionId) return;
  const local = subscription ?? await subscriptionBy(db, providerSubscriptionId, true);
  if (!local) return;
  await recordCycle(db, local, payment, invoice, paymentId, invoiceId);
}

const indiaDate = (seconds: number) => new Date((seconds + 19800) * 1000).toISOString().slice(0, 10);
export async function reconcileCycle(db: CommerceDb, config: Config, subscription: Subscription, paymentId: string, invoiceId: string) {
  const [payment, invoice] = await Promise.all([
    razorpay<InvoicedPayment>(config, `payments/${encodeURIComponent(paymentId)}`),
    razorpay<ProviderInvoice>(config, `invoices/${encodeURIComponent(invoiceId)}`)
  ]);
  return recordCycle(db, subscription, payment, invoice, paymentId, invoiceId);
}

async function recordCycle(db: CommerceDb, subscription: Subscription, payment: InvoicedPayment, invoice: ProviderInvoice, paymentId: string, invoiceId: string) {
  const start = invoice.billing_start ?? 0;
  const end = invoice.billing_end ?? 0;
  if (payment.id !== paymentId || payment.invoice_id !== invoiceId || payment.status !== "captured" || !payment.captured ||
    payment.currency !== "INR" || payment.amount !== subscription.agreed_paise ||
    invoice.subscription_id !== subscription.provider_subscription_id || invoice.payment_id !== paymentId ||
    invoice.status !== "paid" || invoice.currency !== "INR" || invoice.amount !== subscription.agreed_paise ||
    !Number.isSafeInteger(start) || start <= 0 || !Number.isSafeInteger(end)) throw new Error("Subscription invoice mismatch");
  const cycle = cycleDates(indiaDate(start), subscription.frequency);
  if (indiaDate(end) !== cycle.endExclusive) throw new Error("Subscription period mismatch");
  const id = `${subscription.id}:${cycle.start}`;
  await db.batch([
    statement(db, "INSERT OR IGNORE INTO payments (id,subscription_id,amount_paise,captured_at) VALUES (?,?,?,?)",
      payment.id, subscription.id, payment.amount, payment.created_at),
    statement(db, `INSERT INTO subscription_cycles (id,subscription_id,provider_payment_id,start_date,end_date)
      VALUES (?,?,?,?,?) ON CONFLICT(provider_payment_id) DO NOTHING`, id, subscription.id, payment.id, cycle.start, cycle.endExclusive),
    ...cycle.dates.map(date => statement(db, "INSERT OR IGNORE INTO scheduled_deliveries (cycle_id,service_date) VALUES (?,?)", id, date)),
    syncJob(db, "payment", payment.id),
    syncJob(db, "subscription", subscription.id),
    syncJob(db, "cycle", id),
    ...cycle.dates.map(date => syncJob(db,"drop",`${id}:${date}`))
  ]);
}

type EventPayload = Record<string, { entity?: Record<string, unknown> }>;
const providerId = (value: unknown, prefix: string) => typeof value === "string" && new RegExp(`^${prefix}_[A-Za-z0-9]+$`).test(value) ? value : null;

export async function reconcileEvent(db: CommerceDb, config: Config, id: string, type: string, payload: EventPayload) {
  if (await statement(db, "SELECT id FROM webhook_events WHERE id=?", id).first()) return;
  const payment = payload.payment?.entity;
  const paymentId = providerId(payment?.id ?? payload.refund?.entity?.payment_id, "pay");
  const subscriptionId = providerId(payload.subscription?.entity?.id, "sub");
  if (type.startsWith("subscription.") && subscriptionId) {
    const subscription = await subscriptionBy(db, subscriptionId, true);
    if (subscription) {
      const provider = await verifySubscriptionProvider(config, subscription);
      if (provider.id !== subscriptionId || provider.plan_id !== subscription.provider_plan_id) throw new Error("Subscription identity mismatch");
      if (type === "subscription.charged") {
        const invoiceId = providerId(payment?.invoice_id, "inv");
        if (!paymentId) throw new Error("Missing cycle payment");
        if (invoiceId) await reconcileCycle(db, config, subscription, paymentId, invoiceId);
        else await reconcileSubscriptionPayment(db, config, subscription, paymentId);
      }
      await db.batch([
        statement(db, "UPDATE subscriptions SET mandate_status=? WHERE id=?", provider.status, subscription.id),
        syncJob(db, "subscription", subscription.id)
      ]);
    }
  } else if (paymentId && /^(payment\.(authorized|captured|failed)|order\.paid|refund\.(processed|failed))$/.test(type)) {
    const actual = await razorpay<InvoicedPayment>(config, `payments/${paymentId}`);
    const order = await statement(db, "SELECT * FROM orders WHERE provider_order_id=?", actual.order_id ?? "").first<Order>();
    if (order && actual.id === paymentId) await reconcileOrder(db, order, actual);
    if (!order && type === "payment.captured") await reconcileSubscriptionPayment(db, config, null, paymentId, actual);
    const refundId = providerId(payload.refund?.entity?.id, "rfnd");
    if (refundId && await statement(db, "SELECT id FROM payments WHERE id=?", paymentId).first()) {
      const refund = await razorpay<{ id: string; payment_id: string; amount: number; status: string }>(config, `refunds/${refundId}`);
      if (refund.id !== refundId || refund.payment_id !== paymentId || refund.amount > actual.amount ||
          !Number.isSafeInteger(refund.amount) || refund.amount <= 0) throw new Error("Refund mismatch");
      await db.batch([statement(db, `INSERT INTO refunds VALUES (?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET status=CASE WHEN refunds.status='processed' THEN refunds.status ELSE excluded.status END`,
      refundId, paymentId, refund.amount, refund.status), syncJob(db,"refund",refundId)]);
    }
  }
  await db.batch([
    statement(db, "INSERT OR IGNORE INTO webhook_events VALUES (?,?,?)", id, type, nowSeconds()),
    audit(db, "razorpay", type, id)
  ]);
}
