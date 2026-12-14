import { orderStatusToken, type DispatchEnv } from "./dispatch";
import { nowSeconds, statement, type CommerceDb } from "./store";

const receiptStage = "receipt-email";

type CapturedOrder = {
  id: string; reference: string; recipient: string; customer_name: string; first_name: string | null;
  payment_id: string; provider_order_id: string; paid_at: number; total_paise: number; delivery_paise: number;
  method: "delivery" | "pickup" | "courier"; fulfilment_status: string; attempts: number;
};

export async function pollOrderReceipts(db: CommerceDb, env: DispatchEnv, since: unknown) {
  const now = nowSeconds();
  if (typeof since !== "number" || !Number.isSafeInteger(since) || since <= 0 || since > now) return { error: "Invalid receipt activation date." };
  // Keep uncertain sends out of the automatic retry loop.
  await db.batch([
    statement(db, `UPDATE customer_order_messages SET state='REVIEW'
      WHERE stage=? AND state='SENDING' AND next_attempt_at<=?`, receiptStage, now),
    statement(db, `INSERT OR IGNORE INTO customer_order_messages(id,order_id,stage)
      SELECT o.id||':receipt-email',o.id,? FROM orders o
      JOIN checkout_requests q ON q.quote_id=o.quote_id
      WHERE o.payment_status='CAPTURED' AND o.provider_order_id IS NOT NULL
      AND json_extract(q.snapshot,'$.checkoutContact.email') IS NOT NULL
      AND EXISTS (SELECT 1 FROM payments p WHERE p.order_id=o.id AND p.amount_paise=o.total_paise AND p.captured_at>=?)`, receiptStage, since)
  ]);
  const { results } = await statement(db, `SELECT o.id,q.id AS reference,
    json_extract(q.snapshot,'$.checkoutContact.email') AS recipient,
    json_extract(q.snapshot,'$.checkoutContact.name') AS customer_name,
    json_extract(q.snapshot,'$.checkoutContact.firstName') AS first_name,
    p.id AS payment_id,o.provider_order_id,p.captured_at AS paid_at,o.total_paise,
    CASE WHEN q.method='delivery' THEN quote.delivery_paise ELSE 0 END AS delivery_paise,
    q.method,o.fulfilment_status,m.attempts
    FROM customer_order_messages m JOIN orders o ON o.id=m.order_id
    JOIN checkout_requests q ON q.quote_id=o.quote_id JOIN quotes quote ON quote.id=o.quote_id
    JOIN payments p ON p.id=(SELECT p2.id FROM payments p2
      WHERE p2.order_id=o.id AND p2.amount_paise=o.total_paise ORDER BY p2.captured_at,p2.id LIMIT 1)
    WHERE m.stage=? AND m.state='PENDING' AND m.next_attempt_at<=? AND o.payment_status='CAPTURED'
    ORDER BY m.next_attempt_at,m.id LIMIT 5`, receiptStage, now).all<CapturedOrder>();
  const receipts = [];
  for (const row of results) {
    const { results: items } = await statement(db, `SELECT product_id,quantity,unit_paise FROM order_items
      WHERE order_id=? ORDER BY product_id`, row.id).all<{ product_id: string; quantity: number; unit_paise: number }>();
    const id = row.id + ":receipt-email";
    const total = items.reduce((amount, item) => amount + item.quantity * item.unit_paise, row.delivery_paise);
    if (items.length === 0 || total !== row.total_paise || !/^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/.test(row.recipient)) {
      await statement(db,"UPDATE customer_order_messages SET state='REVIEW' WHERE id=? AND state='PENDING'",id).run();
      continue;
    }
    const token = await orderStatusToken(env, row.id);
    const claim = await statement(db, `UPDATE customer_order_messages SET state='SENDING',attempts=attempts+1,next_attempt_at=?
      WHERE id=? AND attempts=? AND state='PENDING' AND EXISTS (SELECT 1 FROM orders WHERE id=? AND payment_status='CAPTURED')`,
    now + 600, id, row.attempts, row.id).run();
    if (!claim.meta.changes) continue;
    const pickupMap = row.method !== "delivery" && row.fulfilment_status !== "REQUESTED" &&
      /^https:\/\/maps\.app\.goo\.gl\/[A-Za-z0-9]+$/.test(env.PICKUP_MAP_URL ?? "") ? env.PICKUP_MAP_URL : undefined;
    receipts.push({
      id, attempt: row.attempts + 1, recipient: row.recipient, customerName: row.customer_name,
      firstName: row.first_name, reference: row.reference, paymentId: row.payment_id, providerOrderId: row.provider_order_id,
      paidAt: row.paid_at, totalPaise: row.total_paise, deliveryPaise: row.delivery_paise, method: row.method,
      review: row.fulfilment_status === "REQUESTED", pickupMap,
      statusUrl: token ? "https://hellohoneybunny.com/order-status#" + token : undefined,
      items: items.map(item => ({ label: item.product_id === "MILK-1L" ? "Fresh goat milk · 1 litre" : "Fresh goat milk · 500 ml",
        quantity: item.quantity, unitPaise: item.unit_paise }))
    });
  }
  return { receipts };
}

export async function completeOrderReceipt(db: CommerceDb, id: string, attempt: number, outcome: unknown) {
  if (outcome !== "sent" && outcome !== "retry" && outcome !== "review") return { error: "Unsupported receipt outcome." };
  const state = outcome === "sent" ? "ACCEPTED" : outcome === "retry" && attempt < 5 ? "PENDING" : "REVIEW";
  await statement(db, `UPDATE customer_order_messages SET state=?,next_attempt_at=?
    WHERE id=? AND stage=? AND attempts=? AND state='SENDING'`, state, nowSeconds()+300, id, receiptStage, attempt).run();
  return { ok: true };
}
