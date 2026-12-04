import { dispatchOrder, orderStatusToken, type DispatchEnv } from "./dispatch";
import { nowSeconds, statement, type CommerceDb } from "./store";

export type NotificationEnv = DispatchEnv & {
  OPERATIONS_EMAIL_KEY?: string;
  OPERATIONS_EMAIL_FROM?: string;
  OPERATIONS_PRIMARY_EMAIL?: string;
  OPERATIONS_BACKUP_EMAIL?: string;
  WHATSAPP_GRAPH_VERSION?: string;
  WHATSAPP_PHONE_NUMBER_ID?: string;
  WHATSAPP_ACCESS_TOKEN?: string;
  WHATSAPP_ORDER_TEMPLATE?: string;
  WHATSAPP_ORDER_LANGUAGE?: string;
};

type Job = { id: string; order_id: string; kind: string; attempts: number };

export async function scanDispatchExceptions(db: CommerceDb) {
  const now = nowSeconds();
  const indiaHour = Math.floor(((now + 19800) % 86400) / 3600);
  await db.batch([
    statement(db, `INSERT OR IGNORE INTO fulfilment_exceptions(reference,kind)
      SELECT o.id,'Razorpay order ID missing' FROM orders o JOIN quotes q ON q.id=o.quote_id
      WHERE o.provider_order_id IS NULL AND o.payment_status='PROCESSING' AND q.expires_at<=?`, now),
    statement(db, `INSERT OR IGNORE INTO fulfilment_exceptions(reference,kind)
      SELECT s.id,'Razorpay mandate ID missing' FROM subscriptions s JOIN subscription_checkouts q ON q.subscription_id=s.id
      WHERE s.provider_subscription_id IS NULL AND s.mandate_status='CREATING' AND q.expires_at<=?`, now),
    statement(db, `UPDATE fulfilment_exceptions SET state='RESOLVED' WHERE state='OPEN'
      AND ((kind='Razorpay order ID missing' AND EXISTS(SELECT 1 FROM orders WHERE id=reference AND provider_order_id IS NOT NULL))
      OR (kind='Razorpay mandate ID missing' AND EXISTS(SELECT 1 FROM subscriptions WHERE id=reference AND provider_subscription_id IS NOT NULL)))`),
    ...(indiaHour >= 6 ? [statement(db, `INSERT OR IGNORE INTO operations_alerts(id,order_id,kind)
      SELECT w.order_id||':overdue',w.order_id,'overdue' FROM fulfilment_work w JOIN orders o ON o.id=w.order_id
      WHERE w.owner IS NULL AND o.payment_status='CAPTURED' AND o.fulfilment_status IN ('CONFIRMED','REQUESTED')
      AND w.created_at<=?`, now - 300)] : []),
    statement(db, `INSERT OR IGNORE INTO sync_jobs(id,entity_type,entity_id,next_attempt_at)
      SELECT 'exception:'||reference,'exception',reference,? FROM fulfilment_exceptions`, now)
  ]);
}

async function sendStaffAlerts(db: CommerceDb, env: NotificationEnv, origin: string) {
  if (!env.OPERATIONS_EMAIL_KEY || !env.OPERATIONS_EMAIL_FROM || !env.OPERATIONS_PRIMARY_EMAIL) return "not configured";
  const { results } = await statement(db, `SELECT id,order_id,kind,attempts FROM operations_alerts
    WHERE sent_at IS NULL AND next_attempt_at<=? AND attempts<8 ORDER BY next_attempt_at LIMIT 5`, nowSeconds()).all<Job>();
  let sent = 0;
  for (const job of results) {
    const now = nowSeconds();
    const claim = await statement(db, `UPDATE operations_alerts SET attempts=attempts+1,next_attempt_at=?
      WHERE id=? AND sent_at IS NULL AND attempts=?`, now + Math.min(1800, 45 * 2 ** job.attempts), job.id, job.attempts).run();
    if (!claim.meta.changes) continue;
    const order = await dispatchOrder(db, job.order_id);
    if (!order || (job.kind === "overdue" && order.owner)) {
      await statement(db,"UPDATE operations_alerts SET sent_at=? WHERE id=?", now, job.id).run();
      continue;
    }
    const to = job.kind === "overdue" ? env.OPERATIONS_BACKUP_EMAIL ?? env.OPERATIONS_PRIMARY_EMAIL : env.OPERATIONS_PRIMARY_EMAIL;
    try {
      const response = await fetch("https://api.resend.com/emails", {
        method: "POST", signal: AbortSignal.timeout(3000),
        headers: { Authorization: `Bearer ${env.OPERATIONS_EMAIL_KEY}`, "Content-Type": "application/json", "Idempotency-Key": job.id },
        body: JSON.stringify({
          from: env.OPERATIONS_EMAIL_FROM, to: [to],
          subject: `Hello Honey Bunny · ${job.kind === "paid" ? "Paid web order" : job.kind === "overdue" ? "Unclaimed paid order" : "Refund update"}`,
          text: `Order ${job.order_id}\nReview and claim it in the private fulfilment queue.\n${origin}/staff-dispatch#${job.order_id}`
        })
      });
      if (response.ok) {
        await statement(db,"UPDATE operations_alerts SET sent_at=? WHERE id=?", now, job.id).run();
        sent++;
      }
    } catch { /* The scheduled retry reuses the same provider idempotency key. */ }
  }
  return sent;
}

async function sendCustomerMessages(db: CommerceDb, env: NotificationEnv) {
  if (!env.WHATSAPP_ACCESS_TOKEN || !/^\d+$/.test(env.WHATSAPP_PHONE_NUMBER_ID ?? "") ||
    !/^v\d+\.\d+$/.test(env.WHATSAPP_GRAPH_VERSION ?? "") || !env.WHATSAPP_ORDER_TEMPLATE || !env.ORDER_STATUS_SECRET) return "not configured";
  await statement(db, `UPDATE customer_order_messages SET state='REVIEW'
    WHERE state='SENDING' AND next_attempt_at<=?`, nowSeconds()).run();
  const { results } = await statement(db, `SELECT id,order_id,stage AS kind,attempts FROM customer_order_messages
    WHERE state='PENDING' AND next_attempt_at<=? ORDER BY next_attempt_at LIMIT 5`, nowSeconds()).all<Job>();
  let sent = 0;
  for (const job of results) {
    const order = await dispatchOrder(db, job.order_id);
    const token = await orderStatusToken(env, job.order_id);
    const claim = await statement(db, `UPDATE customer_order_messages SET state='SENDING',attempts=attempts+1,next_attempt_at=?
      WHERE id=? AND state='PENDING' AND attempts=?`, nowSeconds()+120, job.id, job.attempts).run();
    if (!claim.meta.changes) continue;
    let state = "REVIEW";
    const superseded = order && (
      (["READY","DISPATCHED","FAILED"].includes(job.kind) && order.stage !== job.kind) ||
      (["payment","READY","DISPATCHED","FAILED"].includes(job.kind) && order.payment_status !== "CAPTURED")
    );
    if (superseded) state = "SUPERSEDED";
    else if (order?.phone && token) {
      const updates: Record<string,string> = {
        payment: order.fulfilment_status === "REQUESTED" ? "Payment received, handover under review" : "Payment verified",
        READY: "Ready for collection in Baner, Pune", DISPATCHED: "Out for delivery", FAILED: "Handover needs follow-up",
        REFUNDED: "Full refund recorded", PARTIALLY_REFUNDED: "Partial refund recorded"
      };
      const item = order.product_id === "MILK-1L" ? "1 litre" : "500 ml";
      const amount = new Intl.NumberFormat("en-IN",{style:"currency",currency:"INR"}).format(order.total_paise/100);
      const parameter = (text: string) => ({ type: "text", text });
      try {
        const response = await fetch(`https://graph.facebook.com/${env.WHATSAPP_GRAPH_VERSION}/${env.WHATSAPP_PHONE_NUMBER_ID}/messages`, {
          method: "POST", signal: AbortSignal.timeout(4000),
          headers: { Authorization: `Bearer ${env.WHATSAPP_ACCESS_TOKEN}`, "Content-Type": "application/json" },
          body: JSON.stringify({
            messaging_product: "whatsapp", to: order.phone.replace(/^\+/, ""), type: "template",
            template: {
              name: env.WHATSAPP_ORDER_TEMPLATE, language: { code: env.WHATSAPP_ORDER_LANGUAGE ?? "en" },
              components: [
                { type: "body", parameters: [order.request_id ?? order.id, updates[job.kind], item, amount].map(parameter) },
                { type: "button", sub_type: "url", index: "0", parameters: [parameter(token)] }
              ]
            }
          })
        });
        if (response.ok) state = "ACCEPTED";
        else if (response.status === 429 && job.attempts < 5) state = "PENDING";
      } catch { /* A timeout has an unknown outcome. Staff review it before resending. */ }
    }
    await statement(db,"UPDATE customer_order_messages SET state=?,next_attempt_at=? WHERE id=?",
      state, nowSeconds() + 120, job.id).run();
    if (state === "ACCEPTED") sent++;
  }
  return sent;
}

export async function deliverDispatchNotifications(db: CommerceDb, env: NotificationEnv, origin: string) {
  const [staff, customer] = await Promise.all([sendStaffAlerts(db,env,origin),sendCustomerMessages(db,env)]);
  return { staff, customer };
}
