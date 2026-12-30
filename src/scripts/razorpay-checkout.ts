import { site, withBase } from "../config/site";
export type PaymentReply = { razorpay_payment_id: string; razorpay_order_id: string; razorpay_signature: string };
export type SubscriptionReply = { razorpay_payment_id: string; razorpay_subscription_id: string; razorpay_signature: string };
export type CheckoutContact = { name: string; email: string; contact: string };
export const razorpayBrand = { name: site.name, image: site.url + "/assets/brand/payment-logo.png", theme: { color: "#183d2b" } };
type CheckoutProvider = new (options: {
  key: string; name: string; image?: string; theme?: { color: string }; timeout?: number; modal: { ondismiss: () => void };
} & (
  { order_id: string; amount: number; currency: string; prefill?: CheckoutContact; readonly?: { email: boolean }; handler: (payment: PaymentReply) => Promise<void> }
  | { subscription_id: string; description: string; prefill: { contact: string; name: string }; handler: (payment: SubscriptionReply) => Promise<void> }
)) => { open(): void; on(event: string, handler: () => void): void };

let pendingLoad: Promise<void> | undefined;

export async function loadCheckout() {
  const host = window as Window & { Razorpay?: CheckoutProvider };
  if (!host.Razorpay) {
    pendingLoad ??= new Promise<void>((resolve, reject) => {
      const script = document.createElement("script");
      script.src = "https://checkout.razorpay.com/v1/checkout.js";
      const timer = setTimeout(() => fail(), 10000);
      const fail = () => {
        clearTimeout(timer);
        script.remove();
        reject(new Error("Payment unavailable. Please try again or contact us on WhatsApp."));
      };
      script.onload = () => {
        clearTimeout(timer);
        resolve();
      };
      script.onerror = fail;
      document.head.append(script);
    }).finally(() => { pendingLoad = undefined; });
    await pendingLoad;
  }
  if (!host.Razorpay) throw new Error("Payment unavailable");
  return host.Razorpay;
}

export function analyticsConsent() {
  try { return JSON.parse(localStorage.getItem("hhb_consent_v2") ?? "null")?.analytics === true; }
  catch { return false; }
}
export const track = (event: string, data: object) => {
  return analyticsConsent() && Reflect.get(window, "hhbTrack")?.(event, data) === true;
};


const funnelEvents = new Map<string, Set<string>>();

export function trackCheckoutOnce(event: "add_to_cart" | "begin_checkout", key: string, data: object) {
  const storageKey = `hhb_funnel_${event}`;
  let seen = funnelEvents.get(event) ?? new Set<string>();
  try {
    const saved = sessionStorage.getItem(storageKey);
    if (saved) {
      const parsed = JSON.parse(saved);
      const keys = Array.isArray(parsed) && parsed.every(key => typeof key === "string") ? parsed : [saved];
      seen = new Set([...seen, ...keys]);
    }
  } catch { /* Fall back to in-memory deduplication. */ }
  if (seen.has(key) || !track(event, data)) return;
  seen.add(key);
  funnelEvents.set(event, seen);
  try { sessionStorage.setItem(storageKey, JSON.stringify([...seen])); } catch {}
}

const cartReferences = new Map<string, string>();
const cartReferenceKey = "hhb_funnel_cart_references";

export function trackCartCheckout(key: string, data: object) {
  if (!analyticsConsent()) return;
  let reference = cartReferences.get(key);
  try { reference ??= sessionStorage.getItem(cartReferenceKey + key) ?? undefined; } catch {}
  if (!reference) {
    reference = `cart-${crypto.randomUUID()}`;
    try { sessionStorage.setItem(cartReferenceKey + key, reference); } catch {}
  }
  cartReferences.set(key, reference);
  trackCheckoutOnce("add_to_cart", key, { ...data, checkout_reference: reference });
  return reference;
}

export function checkoutReference(key: string) {
  try { return sessionStorage.getItem(`${key}_reference`) ?? undefined; } catch { return undefined; }
}

export function saveCheckoutReference(key: string, reference?: string) {
  try {
    if (reference) sessionStorage.setItem(`${key}_reference`, reference);
    else sessionStorage.removeItem(`${key}_reference`);
  } catch {}
}

export async function checkoutAnalyticsIdentity() {
  const host = window as Window & { hhbAnalytics?: { measurementId: string }; gtag?: (...args: unknown[]) => void };
  if (!analyticsConsent() || !host.hhbAnalytics || !host.gtag) return;
  const get = (field: string) => new Promise<unknown>(resolve => {
    const deadline = setTimeout(() => resolve(undefined), 250);
    host.gtag!("get", host.hhbAnalytics!.measurementId, field, (value: unknown) => {
      clearTimeout(deadline);
      resolve(value);
    });
  });
  const [clientId, session] = await Promise.all([get("client_id"), get("session_id")]);
  if (typeof clientId !== "string" || !analyticsConsent()) return;
  try {
    const choices = JSON.parse(localStorage.getItem("hhb_consent_v2") ?? "null");
    const sessionId = Number(session);
    return { clientId, sessionId: Number.isSafeInteger(sessionId) && sessionId > 0 ? sessionId : undefined, advertising: choices?.advertising === true, personalization: choices?.personalization === true };
  } catch { return; }
}


export function checkoutConfirmationPath(subscription = false, method?: string) {
  if (subscription) return withBase("/checkout-success?type=subscription");
  if (method === "delivery") return withBase("/checkout-success/delivery");
  if (method === "pickup" || method === "courier") return withBase("/checkout-success/collection");
  return withBase("/checkout-success");
}

export function openCheckoutConfirmation(key: string, access: string, subscription = false, method?: string) {
  try {
    if (!access || sessionStorage.getItem(key) !== access) return false;
    sessionStorage.setItem(`${key}_confirmed`, access);
    saveCheckoutReference(`${key}_confirmed`, checkoutReference(key));
    saveCheckoutReference(key);
    for (const name of Object.keys(sessionStorage)) {
      if (name.startsWith(cartReferenceKey)) sessionStorage.removeItem(name);
    }
    sessionStorage.removeItem(key);
    sessionStorage.removeItem("hhb_funnel_add_to_cart");
    sessionStorage.removeItem("hhb_funnel_begin_checkout");
  } catch { return false; }
  funnelEvents.clear();
  cartReferences.clear();
  window.location.assign(checkoutConfirmationPath(subscription, method));
  return true;
}
