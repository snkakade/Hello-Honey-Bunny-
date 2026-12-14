import { indianMobile } from "../../data/indian-mobile";
import { isFulfilmentMethod } from "../../data/checkout-fulfilment";
import { isDispatchStaff } from "./dispatch";
import { pinPattern, productIds, toPaise } from "./pricing";
import { accessHash } from "./razorpay";
import { audit, nowSeconds, statement, syncJob, type CommerceDb } from "./store";

export const offlinePaymentModes = { cash: "Cash", upi: "UPI", card: "Card", bank_transfer: "Bank transfer", other: "Other" } as const;

export async function recordOfflineOrder(db: CommerceDb, body: Record<string, unknown>, actor: string) {
  const field = (key: string) => typeof body[key] === "string" ? body[key].trim() : "";
  const name = field("name");
  const phone = indianMobile(field("phone"));
  const email = field("email");
  const paymentMode = field("paymentMode");
  const paymentReference = field("paymentReference");
  const receivedBy = field("receivedBy");
  const method = field("method");
  const address = method === "delivery" ? field("address") : null;
  const pin = method === "delivery" ? field("pin") : "";
  const productId = field("productId");
  const quantity = Number(field("quantity"));
  const requestId = field("requestId");
  const invalid = (error: string) => ({ error, status: 400 });
  if (!/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(requestId)) return invalid("Reopen the form and try again.");
  if (name.length < 2 || name.length > 120) return invalid("Enter the customer’s name.");
  if (!phone) return invalid("Enter a valid 10-digit Indian mobile number. The +91 prefix is optional.");
  if (email && (email.length > 254 || !/^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/.test(email))) {
    return invalid("Enter a valid email address or leave it blank.");
  }
  if (!Object.hasOwn(offlinePaymentModes, paymentMode) || !isDispatchStaff(receivedBy) ||
      (paymentMode !== "cash" && !paymentReference) || paymentReference.length > 120 || /[\r\n]/.test(paymentReference)) {
    return invalid("Choose a payment mode and a staff member. Enter the reference for non-cash payments.");
  }
  if (!isFulfilmentMethod(method) || (method === "delivery" && (!address || address.length < 8 || address.length > 280 || !pinPattern.test(pin))) ||
      !productIds.some(id => id === productId) || !Number.isInteger(quantity) || quantity < 1 || quantity > 24) {
    return invalid("Check the item, quantity and fulfilment details.");
  }
  const amount = (key: string) => {
    const value = field(key);
    if (!value) return 0;
    if (!/^\d{1,6}(?:\.\d{1,2})?$/.test(value)) throw new Error("Invalid amount");
    return Number(value) ? toPaise(Number(value)) : 0;
  };
  let paid: number, discount: number, deliveryFee: number;
  try {
    paid = amount("paid");
    discount = amount("discount");
    deliveryFee = method === "delivery" ? amount("deliveryFee") : 0;
    if (paid - deliveryFee < quantity) throw new Error("Invalid amount");
  } catch {
    return invalid("Enter the amount received and check the discount and any included delivery fee.");
  }
  const reference = `offline-${requestId.toLowerCase()}`;
  const customer = `guest-${reference}`;
  const existingOrder = () => statement(db, "SELECT fulfilment_status FROM orders WHERE id=?", reference).first<{ fulfilment_status: string }>();
  const existing = await existingOrder();
  if (existing) return { reference, needsStockReview: existing.fulfilment_status === "REQUESTED" };
  const paymentId = paymentReference
    ? `offline-payment-${await accessHash(paymentReference.toUpperCase())}`
    : `offline-payment-${requestId.toLowerCase()}`;
  const access = await accessHash(crypto.randomUUID());
  const now = nowSeconds();
  const milk = paid - deliveryFee;
  const unitPaise = Math.round(milk / quantity);
  // The amount received is authoritative. The unit amount is the net milk amount per pack, rounded to paise.
  const items = JSON.stringify([{ productId, quantity, unitPricePaise: unitPaise, lineTotalPaise: milk }]);
  const storedDelivery = deliveryFee || 1; // Legacy quotes require a positive delivery amount.
  const snapshot = JSON.stringify({
    checkoutContact: { name, ...(email ? { email } : {}), firstName: name.split(/\s+/, 1)[0], submittedAt: now },
    offline: { paymentMode, paymentReference, receivedBy, discountPaise: discount, deliveryFeePaise: deliveryFee }
  });
  try {
    await db.batch([
      statement(db, "INSERT OR IGNORE INTO pricing_versions VALUES ('offline-staff','{}',?)", now),
      statement(db, "INSERT INTO customers(id,verified_contact) VALUES (?,?)", customer, customer),
      statement(db, `INSERT INTO quotes(id,customer_id,pin,pricing_version,items,subtotal_paise,delivery_paise,total_paise,expires_at,approved_at)
        VALUES (?,?,?,'offline-staff',?,?,?,?,?,?)`, reference, customer, pin, items, milk, storedDelivery, milk + storedDelivery, now + 900, now),
      statement(db, `INSERT INTO checkout_requests(id,access_hash,pin,product_id,method,phone,address,snapshot,expires_at,quote_id)
        VALUES (?,?,?,?,?,?,?,?,?,?)`, reference, access, pin, productId, method, `+91${phone}`, address, snapshot, now + 900, reference),
      statement(db, `INSERT INTO checkout_stock_holds (quote_id,product_id)
        SELECT ?,product_id FROM checkout_stock WHERE product_id=? AND available>=?`, reference, productId, quantity),
      statement(db, `INSERT INTO orders(id,quote_id,customer_id,total_paise,fulfilment_status)
        SELECT id,id,customer_id,?,CASE WHEN EXISTS (SELECT 1 FROM checkout_stock_holds WHERE quote_id=quotes.id)
          THEN 'CONFIRMED' ELSE 'REQUESTED' END FROM quotes WHERE id=?`, paid, reference),
      statement(db, "INSERT INTO order_items(order_id,product_id,quantity,unit_paise) VALUES (?,?,?,?)", reference, productId, quantity, unitPaise),
      statement(db, "INSERT INTO payments(id,order_id,amount_paise,captured_at) VALUES (?,?,?,?)", paymentId, reference, paid, now),
      statement(db, "UPDATE orders SET payment_status='CAPTURED' WHERE id=?", reference),
      audit(db, actor, "offline.order.recorded", reference),
      syncJob(db, "order", reference)
    ]);
  } catch (error) {
    const saved = await existingOrder();
    if (saved) return { reference, needsStockReview: saved.fulfilment_status === "REQUESTED" };
    if (paymentReference && await statement(db, "SELECT id FROM payments WHERE id=?", paymentId).first()) {
      return { error: "That payment reference is already linked to an offline order.", status: 409 };
    }
    throw error;
  }
  return { reference, needsStockReview: (await existingOrder())?.fulfilment_status === "REQUESTED" };
}
