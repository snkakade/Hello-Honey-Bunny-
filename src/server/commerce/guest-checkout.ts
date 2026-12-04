import { fullDeliveryAddress } from "./fulfilment";
import { isFulfilmentMethod, type FulfilmentMethod } from "../../data/checkout-fulfilment";
import { calculateQuote, pinPattern, productIds } from "./pricing";
import { accessHash } from "./razorpay";
import { readPricing, type PricingEnv } from "./sheets";
import { nowSeconds, statement, type CommerceDb, type Order, type Quote } from "./store";

type Price = NonNullable<ReturnType<typeof calculateQuote>>;
type Health = "pending" | "approved" | "expired" | "declined" | "recorded";
export type GuestRequest = {
  id: string;
  pin: string;
  product_id: string;
  method: FulfilmentMethod;
  phone: string;
  address: string | null;
  snapshot: string;
  expires_at: number;
  quote_id: string | null;
  declined_at: number | null;
  handover_at: number | null;
  service_date: string | null;
};

export const guestTotals = (subtotalPaise: number, deliveryPaise: number, method: FulfilmentMethod) => {
  const deliveryFeePaise = method === "delivery" ? deliveryPaise : 0;
  return { subtotalPaise, deliveryFeePaise, totalPaise: subtotalPaise + deliveryFeePaise };
};

export function guestById(db: CommerceDb, id: string) {
  return statement(db, "SELECT * FROM checkout_requests WHERE id=?", id).first<GuestRequest>();
}

export function guestByHash(db: CommerceDb, hash: string) {
  return statement(db, "SELECT * FROM checkout_requests WHERE access_hash=?", hash).first<GuestRequest>();
}

export function guestPrice(request: GuestRequest) {
  return JSON.parse(request.snapshot) as Price & { pricingVersion: string; catalogSnapshot: string };
}

export async function guestStatus(db: CommerceDb, request: GuestRequest) {
  const price = guestPrice(request);
  const quote = request.quote_id
    ? await statement(db, "SELECT * FROM quotes WHERE id=?", request.quote_id).first<Quote>()
    : null;
  const order = quote
    ? await statement(db, "SELECT * FROM orders WHERE quote_id=?", quote.id).first<Order>()
    : null;
  const status = order?.payment_status ?? "UNPAID";
  const state: Health = ["CAPTURED", "PARTIALLY_REFUNDED", "REFUNDED"].includes(status) ? "recorded"
    : request.declined_at ? "declined"
    : (quote?.expires_at ?? request.expires_at) <= nowSeconds() ? "expired"
    : quote?.approved_at ? "approved" : "pending";
  return {
    requestId: request.id, pinCode: request.pin, productId: request.product_id, method: request.method,
    ...guestTotals(price.subtotalPaise, price.deliveryFeePaise, request.method),
    expiresAt: quote?.expires_at ?? request.expires_at, state, paymentStatus: status,
    fulfilmentReview: status === "CAPTURED" && order?.fulfilment_status === "REQUESTED",
    serviceDate: request.service_date, handoverAt: request.handover_at
  };
}

export async function submitGuest(db: CommerceDb, env: PricingEnv, body: Record<string, unknown>, hash: string, allowUnlistedCollection = false) {
  const { pinCode, productId, method } = body;
  const quantity = body.quantity ?? 1;
  const phone = typeof body.phone === "string" ? body.phone.trim().replace(/[\s-]/g, "").replace(/^(?:\+91|0091)/, "") : "";
  const address = fullDeliveryAddress(body.house, body.address);
  if (typeof pinCode !== "string" || (pinCode !== "" || method === "delivery") && !pinPattern.test(pinCode) ||
      typeof quantity !== "number" || !Number.isInteger(quantity) || quantity < 1 || quantity > 24 || !productIds.some(id => id === productId) ||
      !isFulfilmentMethod(method) || !/^[6-9]\d{9}$/.test(phone) || (method === "delivery" && !address)) {
    return { status: 400, data: { error: "Enter a valid mobile number and, for delivery, your house or flat and street address." } };
  }
  const savedAddress = method === "delivery" ? address : null;
  const pricing = await readPricing(env);
  const quote = calculateQuote(pricing, pinCode, [{ productId, quantity }], allowUnlistedCollection && method !== "delivery");
  if (!quote) return { status: 409, data: { error: "Online checkout is unavailable for this PIN." } };
  const total = guestTotals(quote.subtotalPaise, quote.deliveryFeePaise, method).totalPaise;
  if (body.expectedTotalPaise !== total) {
    return { status: 409, data: { error: "The price has changed. Check the total and try again." } };
  }

  // The access token also makes retries of this submission idempotent.
  const pricingVersion = await accessHash(JSON.stringify([pricing.products, pricing.plans, [...pricing.fees].sort()]));
  const catalogSnapshot = JSON.stringify([pricing.products, pricing.plans]);
  await statement(db, `INSERT OR IGNORE INTO checkout_requests (id,access_hash,pin,product_id,method,phone,address,snapshot,expires_at)
    VALUES (?,?,?,?,?,?,?,?,?)`, crypto.randomUUID(), hash, pinCode, String(productId), method, "+91" + phone, savedAddress,
    JSON.stringify({ ...quote, pricingVersion, catalogSnapshot }), nowSeconds() + 7200).run();
  const saved = await guestByHash(db, hash);
  if (!saved || saved.pin !== pinCode || saved.product_id !== productId || saved.method !== method ||
      saved.phone !== "+91" + phone || saved.address !== savedAddress || guestPrice(saved).items[0]?.quantity !== quantity) {
    return { status: 409, data: { error: "This checkout already has a request. Check its status first." } };
  }
  return { status: 201, data: await guestStatus(db, saved) };
}
