type RazorpayEnv = Partial<Record<`RAZORPAY_${"TEST" | "LIVE"}_${"KEY_ID" | "KEY_SECRET" | "WEBHOOK_SECRET"}`, string>> & {
  RAZORPAY_MODE?: string;
  COMMERCE_ENVIRONMENT?: string;
  RAZORPAY_KEY_ID?: string;
  RAZORPAY_KEY_SECRET?: string;
};

export function razorpayConfig(env: RazorpayEnv) {
  const mode = env.RAZORPAY_MODE ?? "test";
  if (mode !== "test" && mode !== "live") throw new Error("Invalid payment mode");
  if (env.COMMERCE_ENVIRONMENT === "production" && mode !== "live") throw new Error("Production requires Live Razorpay credentials");
  const tag = mode === "test" ? "TEST" : "LIVE";
  const keyId = env[`RAZORPAY_${tag}_KEY_ID`] ?? env.RAZORPAY_KEY_ID;
  const secret = env[`RAZORPAY_${tag}_KEY_SECRET`] ?? env.RAZORPAY_KEY_SECRET;
  if (!keyId?.startsWith(`rzp_${mode}_`) || !secret) throw new Error("Payment credentials unavailable");
  return { keyId, secret, webhookSecret: env[`RAZORPAY_${tag}_WEBHOOK_SECRET`], mode };
}

export class RazorpayApiError extends Error {
  constructor(readonly status: 401 | 500) {
    super("Payment provider request failed");
  }
}

export async function razorpay<T>(config: ReturnType<typeof razorpayConfig>, path: string, payload?: object, timeoutMs = 10000) {
  const response = await fetch(`https://api.razorpay.com/v1/${path}`, {
    method: payload ? "POST" : "GET",
    headers: { Authorization: `Basic ${btoa(`${config.keyId}:${config.secret}`)}`, "Content-Type": "application/json" },
    body: payload ? JSON.stringify(payload) : undefined,
    signal: AbortSignal.timeout(timeoutMs)
  }).catch(() => { throw new RazorpayApiError(500); });
  if (!response.ok) throw new RazorpayApiError(response.status === 401 || response.status === 403 ? 401 : 500);
  return await response.json().catch(() => { throw new RazorpayApiError(500); }) as T;
}

export async function verifySignature(secret: string, body: string, signature: unknown) {
  if (typeof signature !== "string" || !/^[a-f0-9]{64}$/i.test(signature)) return false;
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  const bytes = Uint8Array.from(signature.match(/../g)!, hex => Number.parseInt(hex, 16));
  return crypto.subtle.verify("HMAC", key, bytes, encoder.encode(body));
}

export async function accessHash(token: string) {
  return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token))), byte => byte.toString(16).padStart(2, "0")).join("");
}

export type ProviderPayment = {
  id: string; order_id: string; amount: number; currency: string; status: string; captured: boolean; created_at: number;
  amount_refunded?: number;
  method?: string;
};
export function capturedPayment(payment: ProviderPayment, providerOrder: string, amount: number) {
  return payment.order_id === providerOrder && payment.currency === "INR" && payment.amount === amount &&
    payment.captured === true && ["captured", "refunded"].includes(payment.status);
}


export function providerPaymentMethod(payment: ProviderPayment) {
  return /^(upi|card|netbanking|wallet|emi|paylater|cardless_emi)$/.test(payment.method ?? "") ? payment.method : undefined;
}
