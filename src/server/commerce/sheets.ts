import { deliveryRateExport, deliveryRateExportVersion } from "./delivery-rate-export";
import { parsePricing } from "./pricing";
import { statement, type CommerceDb } from "./store";

export type PricingEnv = {
  COMMERCE_ENVIRONMENT?: string;
  COMMERCE_DB?: CommerceDb;
  COMMERCE_APPROVED_PRICING_VERSION?: string;
  RAZORPAY_MODE?: string;
  CHECKOUT_TEST_PRICING_SNAPSHOT?: string;
  CHECKOUT_TEST_COUPON_HASH?: string;
  GOOGLE_SHEETS_DELIVERY_RATES_ID?: string;
  GOOGLE_PRICING_CLIENT_EMAIL?: string;
  GOOGLE_PRICING_PRIVATE_KEY?: string;
  PRODUCT_PRICING_RANGE?: string;
  DELIVERY_EXPORT_RANGE?: string;
  PRICING_CACHE_TTL_SECONDS?: string;
};

function base64url(bytes: Uint8Array) {
  return btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

export async function googleToken(email: string, privateKey: string, write = false) {
  const tokenUrl = "https://oauth2.googleapis.com/token";
  const encoder = new TextEncoder();
  const now = Math.floor(Date.now() / 1000);
  const encode = (value: object) => base64url(encoder.encode(JSON.stringify(value)));
  const message = `${encode({ alg: "RS256", typ: "JWT" })}.${encode({
    iss: email, scope: `https://www.googleapis.com/auth/spreadsheets${write ? "" : ".readonly"}`,
    aud: tokenUrl, iat: now, exp: now + 300
  })}`;
  const der = Uint8Array.from(atob(privateKey.replace(/-----[^-]+-----|\s|\\n/g, "")), char => char.charCodeAt(0));
  const key = await crypto.subtle.importKey("pkcs8", der, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
  const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, encoder.encode(message));
  const response = await fetch(tokenUrl, {
    method: "POST", body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: `${message}.${base64url(new Uint8Array(signature))}`
    }), signal: AbortSignal.timeout(5000)
  });
  if (!response.ok) throw new Error("Google authorization unavailable");
  const data = await response.json() as { access_token?: string };
  if (!data.access_token) throw new Error("Google authorization unavailable");
  return data.access_token;
}

async function fetchPricing(env: PricingEnv) {
  if (env.COMMERCE_ENVIRONMENT !== "production" && env.RAZORPAY_MODE === "test" && env.CHECKOUT_TEST_PRICING_SNAPSHOT) {
    const { pricing, approvedDelivery } = JSON.parse(env.CHECKOUT_TEST_PRICING_SNAPSHOT);
    return parsePricing(pricing, approvedDelivery);
  }
  const { GOOGLE_SHEETS_DELIVERY_RATES_ID: id, GOOGLE_PRICING_CLIENT_EMAIL: email, GOOGLE_PRICING_PRIVATE_KEY: key } = env;
  if (!email && !key && env.COMMERCE_DB && /^[a-f0-9]{64}$/.test(env.COMMERCE_APPROVED_PRICING_VERSION ?? "")) {
    const version = env.COMMERCE_APPROVED_PRICING_VERSION!;
    const source = await statement(env.COMMERCE_DB, "SELECT snapshot FROM pricing_versions WHERE id=?", version).first<{ snapshot: string }>();
    if (!source) throw new Error("Approved pricing version unavailable");
    const { sheetPricing } = JSON.parse(source.snapshot);
    if (version === deliveryRateExportVersion) return parsePricing(sheetPricing, deliveryRateExport);
    const { results: rates } = await statement(env.COMMERCE_DB, "SELECT pin,fee_paise FROM delivery_rates WHERE version_id=?", version)
      .all<{ pin: string; fee_paise: number }>();
    return parsePricing(sheetPricing, [["pin_code", "delivery_fee_inr"], ...rates.map(rate => [rate.pin, rate.fee_paise / 100])]);
  }
  if (!id || !email || !key) throw new Error("Pricing source unavailable");
  const access = await googleToken(email, key);
  const query = new URLSearchParams({ valueRenderOption: "UNFORMATTED_VALUE" });
  query.append("ranges", env.PRODUCT_PRICING_RANGE ?? "'Product and Subscription Pricing'!A1:H13");
  query.append("ranges", env.DELIVERY_EXPORT_RANGE ?? "'Checkout Export'!A1:B1000");
  const response = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(id)}/values:batchGet?${query}`, {
    headers: { Authorization: `Bearer ${access}` }, signal: AbortSignal.timeout(5000)
  });
  if (!response.ok) throw new Error("Pricing source unavailable");
  const data = await response.json() as { valueRanges?: { values?: unknown[][] }[] };
  return parsePricing(data.valueRanges?.[0]?.values ?? [], data.valueRanges?.[1]?.values ?? []);
}


let cached: { env: PricingEnv; expiresAt: number; pending: ReturnType<typeof fetchPricing> } | undefined;
export function readPricing(env: PricingEnv, allowCache = false) {
  if (!allowCache) return fetchPricing(env);
  const ttl = Number(env.PRICING_CACHE_TTL_SECONDS ?? 300);
  if (!Number.isSafeInteger(ttl) || ttl < 1 || ttl > 900) return fetchPricing(env);
  if (cached?.env === env && cached.expiresAt > Date.now()) return cached.pending;
  const pending = fetchPricing(env);
  cached = { env, pending, expiresAt: Date.now() + ttl * 1000 };
  void pending.catch(() => { if (cached?.pending === pending) cached = undefined; });
  return pending;
}
