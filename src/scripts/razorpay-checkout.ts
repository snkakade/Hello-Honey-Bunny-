import { withBase } from "../config/site";
export type PaymentReply = { razorpay_payment_id: string; razorpay_order_id: string; razorpay_signature: string };
export type SubscriptionReply = { razorpay_payment_id: string; razorpay_subscription_id: string; razorpay_signature: string };
type CheckoutProvider = new (options: {
  key: string; name: string; timeout?: number; modal: { ondismiss: () => void };
} & (
  { order_id: string; amount: number; currency: string; handler: (payment: PaymentReply) => Promise<void> }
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


const funnelEvents = new Map<string, string>();

export function trackCheckoutOnce(event: "add_to_cart" | "begin_checkout", key: string, data: object) {
  const storageKey = `hhb_funnel_${event}`;
  if (funnelEvents.get(event) === key) return;
  try { if (sessionStorage.getItem(storageKey) === key) return; } catch {}
  if (!track(event, data)) return;
  funnelEvents.set(event, key);
  try { sessionStorage.setItem(storageKey, key); } catch {}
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


export function openCheckoutConfirmation(key: string, access: string, subscription = false) {
  try {
    if (!access || sessionStorage.getItem(key) !== access) return false;
    sessionStorage.setItem(`${key}_confirmed`, access);
    sessionStorage.removeItem(key);
    sessionStorage.removeItem("hhb_funnel_add_to_cart");
    sessionStorage.removeItem("hhb_funnel_begin_checkout");
  } catch { return false; }
  window.location.assign(withBase(subscription ? "/checkout-success?type=subscription" : "/checkout-success"));
  return true;
}
