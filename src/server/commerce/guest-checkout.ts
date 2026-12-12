import { checkoutName } from "./checkout-name";
import { campaignKeys, campaignParameters } from "../../scripts/analytics-context";
import { fullDeliveryAddress } from "./fulfilment";
import { isFulfilmentMethod, type FulfilmentMethod } from "../../data/checkout-fulfilment";
import { calculateQuote, pinPattern, productIds } from "./pricing";
import { accessHash } from "./razorpay";
import { readPricing, type PricingEnv } from "./sheets";
import { nowSeconds, statement, type CommerceDb, type Order, type Quote } from "./store";

type Price = NonNullable<ReturnType<typeof calculateQuote>>;
type CheckoutContact = { name: string; firstName?: string; lastName?: string; email: string; submittedAt: number };

const paymentTestCouponHash = "c8241cbe13ead9f8f9c495bf67e648b16c6d48e42de6f20a6b7314e8f87436d5";

// Preserve coupon attribution for orders created before codes were saved.
export const guestCouponLabel = "CHECKOUT_TEST_99";

export async function validGuestCoupon(code: unknown, env: PricingEnv) {
  const hash = env.RAZORPAY_MODE === "test" && env.COMMERCE_ENVIRONMENT !== "production"
    ? env.CHECKOUT_TEST_COUPON_HASH ?? paymentTestCouponHash : paymentTestCouponHash;
  return typeof code === "string" && /^[a-z0-9]{1,40}$/i.test(code.trim()) &&
    await accessHash(code.trim().toUpperCase()) === hash;
}

export function applyGuestCoupon(quote: Price, applied: boolean, includeDelivery = true) {
  if (!applied) return { ...quote, discountPaise: 0, deliveryDiscountPaise: 0 };
  const items = quote.items.map(item => {
    const unitPricePaise = Math.round(item.unitPricePaise / 100);
    return { ...item, unitPricePaise, lineTotalPaise: unitPricePaise * item.quantity };
  });
  const subtotalPaise = items.reduce((sum, item) => sum + item.lineTotalPaise, 0);
  // Quote storage requires a positive delivery charge for delivery orders.
  const deliveryFeePaise = includeDelivery && quote.deliveryFeePaise > 0
    ? Math.max(1, Math.round(quote.deliveryFeePaise / 100))
    : quote.deliveryFeePaise;
  return {
    ...quote, items, subtotalPaise, deliveryFeePaise, totalPaise: subtotalPaise + deliveryFeePaise,
    discountPaise: quote.subtotalPaise - subtotalPaise,
    deliveryDiscountPaise: quote.deliveryFeePaise - deliveryFeePaise
  };
}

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
  return JSON.parse(request.snapshot) as Price & { pricingVersion: string; catalogSnapshot: string; discountPaise?: number; deliveryDiscountPaise?: number; couponCode?: string; checkoutContact?: CheckoutContact };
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
    quantity: price.items[0]?.quantity,
    coupon: (price.discountPaise ?? 0) > 0 ? price.couponCode ?? guestCouponLabel : undefined,
    discountPaise: price.discountPaise ?? 0,
    deliveryDiscountPaise: request.method === "delivery" ? price.deliveryDiscountPaise ?? 0 : 0,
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
  const customerName = checkoutName(body);
  const email = typeof body.email === "string" ? body.email.trim() : "";
  if (typeof pinCode !== "string" || (pinCode !== "" || method === "delivery") && !pinPattern.test(pinCode) ||
      typeof quantity !== "number" || !Number.isInteger(quantity) || quantity < 1 || quantity > 24 || !productIds.some(id => id === productId) ||
      !isFulfilmentMethod(method) || !/^[6-9]\d{9}$/.test(phone) || (method === "delivery" && !address)) {
    return { status: 400, data: { error: "Enter a valid mobile number and, for delivery, your house or flat and street address." } };
  }
  if (!customerName || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return { status: 400, data: { error: "Enter your first name, last name and a valid email address." } };
  }
  const savedAddress = method === "delivery" ? address : null;
  const attribution = body.orderAttribution;
  const campaignInput = new URLSearchParams();
  let campaign = {};
  if (attribution && typeof attribution === "object") {
    const { campaign: supplied, analytics, advertising } = attribution as Record<string, unknown>;
    if (supplied && typeof supplied === "object") {
      for (const key of campaignKeys) {
        const value = (supplied as Record<string, unknown>)[key];
        if (typeof value === "string") campaignInput.set(key, value);
      }
      campaign = Object.fromEntries(campaignParameters(campaignInput, advertising === true, analytics === true));
    }
  }
  const pricing = await readPricing(env);
  const baseQuote = calculateQuote(pricing, pinCode, [{ productId, quantity }], allowUnlistedCollection && method !== "delivery");
  if (!baseQuote) return { status: 409, data: { error: "Online checkout is unavailable for this PIN." } };
  const { couponCode } = body;
  const applied = typeof couponCode === "string" && await validGuestCoupon(couponCode, env);
  if (couponCode !== undefined && couponCode !== "" && !applied) {
    return { status: 400, data: { error: "That coupon code is invalid." } };
  }
  const quote = applyGuestCoupon(baseQuote, applied);
  const confirmedCoupon = applied ? couponCode.trim().toUpperCase() : undefined;
  const total = guestTotals(quote.subtotalPaise, quote.deliveryFeePaise, method).totalPaise;
  if (body.expectedTotalPaise !== total) {
    return { status: 409, data: { error: "The price has changed. Check the total and try again." } };
  }

  // The access token also makes retries of this submission idempotent.
  const pricingVersion = await accessHash(JSON.stringify([pricing.products, pricing.plans, [...pricing.fees].sort()]));
  const catalogSnapshot = JSON.stringify([pricing.products, pricing.plans]);
  await statement(db, `INSERT OR IGNORE INTO checkout_requests (id,access_hash,pin,product_id,method,phone,address,snapshot,expires_at)
    VALUES (?,?,?,?,?,?,?,?,?)`, crypto.randomUUID(), hash, pinCode, String(productId), method, "+91" + phone, savedAddress,
    JSON.stringify({ ...quote, couponCode: confirmedCoupon, pricingVersion, catalogSnapshot, checkoutContact: { ...customerName, email, submittedAt: nowSeconds() }, campaign }),
    nowSeconds() + 7200).run();
  const saved = await guestByHash(db, hash);
  const savedPrice = saved && guestPrice(saved);
  const savedContact = savedPrice?.checkoutContact;
  if (!saved || !savedPrice || saved.pin !== pinCode || saved.product_id !== productId || saved.method !== method ||
      saved.phone !== "+91" + phone || saved.address !== savedAddress || savedPrice.items[0]?.quantity !== quantity ||
      (savedContact && (savedContact.name !== customerName.name || savedContact.email !== email ||
        (savedContact.firstName !== undefined && customerName.firstName !== undefined &&
          (savedContact.firstName !== customerName.firstName || savedContact.lastName !== customerName.lastName)))) ||
      (savedPrice.discountPaise ?? 0) !== quote.discountPaise) {
    return { status: 409, data: { error: "This checkout already has a request. Check its status first." } };
  }
  return { status: 201, data: await guestStatus(db, saved) };
}
