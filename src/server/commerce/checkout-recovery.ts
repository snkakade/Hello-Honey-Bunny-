import { reconcileOrder } from "./reconcile";
import { razorpay, razorpayConfig, type ProviderPayment } from "./razorpay";
import { nowSeconds, statement, type CommerceDb, type Order } from "./store";

type HeldOrder = Order & { quote_id: string; product_id: string; provider_order_id: string };

export async function recoverExpiredCheckoutStock(db: CommerceDb, config: ReturnType<typeof razorpayConfig>) {
  const now = nowSeconds();
  const { results } = await statement(db, `SELECT o.*, h.product_id FROM checkout_stock_holds h
    JOIN quotes q ON q.id=h.quote_id JOIN orders o ON o.quote_id=q.id
    LEFT JOIN checkout_recovery_checks c ON c.order_id=o.id
    WHERE COALESCE(c.next_check_at,0)<=? AND q.expires_at<=? AND o.provider_order_id IS NOT NULL
    AND o.payment_status IN ('UNPAID','PROCESSING','FAILED','AUTHORIZED')
    ORDER BY q.expires_at LIMIT 12`, now, now - 300).all<HeldOrder>();
  let released = 0;
  let pending = 0;
  let errors = 0;
  await Promise.all(results.map(async order => {
    const claim = await statement(db, `INSERT INTO checkout_recovery_checks VALUES (?,?)
      ON CONFLICT(order_id) DO UPDATE SET next_check_at=excluded.next_check_at WHERE next_check_at<=?`,
    order.id, now + 900, now).run();
    if (claim.meta.changes !== 1) return;
    try {
      const payments = await razorpay<{ count: number; items: ProviderPayment[] }>(
        config, `orders/${encodeURIComponent(order.provider_order_id)}/payments?count=100`
      );
      if (!Array.isArray(payments.items) || payments.count !== payments.items.length ||
          payments.items.length >= 100 ||
          payments.items.some(payment => payment.order_id !== order.provider_order_id || payment.currency !== "INR" || payment.amount !== order.total_paise)) {
        errors++;
        return;
      }
      const paid = payments.items.find(payment => payment.captured);
      if (paid) {
        await reconcileOrder(db, order, paid);
        return;
      }
      if (payments.items.some(payment => payment.status !== "failed")) {
        pending++;
        return;
      }
      await db.batch([
        statement(db, `INSERT OR IGNORE INTO released_checkout_holds
          SELECT h.quote_id,h.product_id,? FROM checkout_stock_holds h
          JOIN orders o ON o.quote_id=h.quote_id
          WHERE o.id=? AND o.payment_status IN ('UNPAID','PROCESSING','FAILED','AUTHORIZED')`, now, order.id),
        statement(db, `DELETE FROM checkout_stock_holds WHERE quote_id=? AND EXISTS (
          SELECT 1 FROM released_checkout_holds WHERE quote_id=checkout_stock_holds.quote_id
        ) AND EXISTS (SELECT 1 FROM orders WHERE id=? AND payment_status IN ('UNPAID','PROCESSING','FAILED','AUTHORIZED'))`, order.quote_id, order.id)
      ]);
      released++;
    } catch {
      // Keep the hold when the payment provider cannot confirm the state.
      errors++;
    }
  }));
  return { released, pending, errors };
}
