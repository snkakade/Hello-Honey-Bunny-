import { acknowledgeBrowserPurchase, claimSubscriptionBrowserPurchase, hasServerMeasurement, storeCheckoutAttribution, type CheckoutMeasurementEnv } from "./checkout-measurement";
import { fullDeliveryAddress } from "./fulfilment";
import { pinPattern } from "./pricing";
import { razorpay, razorpayConfig, verifySignature } from "./razorpay";
import { reconcileSubscriptionPayment, subscriptionBy, verifySubscriptionProvider } from "./reconcile";
import { readPricing, type PricingEnv } from "./sheets";
import { nowSeconds, statement, syncJob, type CommerceDb } from "./store";

// Plan IDs are account-scoped Razorpay references. Checkout validates the amount and cadence before authorization.
const providerPlans = {
  "HHB-500-D28-V1": { key: "500_DAILY", live: "plan_U6hppXK3kMniHp" },
  "HHB-500-A14-V1": { key: "500_ALTERNATE", live: "plan_U6hqG9sXjZSpqD" },
  "HHB-1000-D28-V1": { key: "1000_DAILY", live: "plan_U6hqYF5MKVWT8M" },
  "HHB-1000-A14-V1": { key: "1000_ALTERNATE", live: "plan_U6hqy8xCHqk783" },
  "HHB-500-W8-V1": { key: "500_TWICE_WEEKLY", live: "plan_U8sT0XRgncKdTa" },
  "HHB-1000-W8-V1": { key: "1000_TWICE_WEEKLY", live: "plan_U8sZ0IlMlXwjwY" }
} as const;
type PlanKey = (typeof providerPlans)[keyof typeof providerPlans]["key"];

export type SubscriptionCheckoutEnv = CheckoutMeasurementEnv & PricingEnv & Parameters<typeof razorpayConfig>[0]
  & Partial<Record<`RAZORPAY_${"TEST" | "LIVE"}_PLAN_${PlanKey}`, string>>
  & { CHECKOUT_ENABLED?: string; SUBSCRIPTIONS_ENABLED?: string; SUBSCRIPTION_TOTAL_COUNT?: string };

const unavailable = () => Response.json({ error: "Subscription checkout is temporarily unavailable. Please try again." }, { status: 503 });
const invalid = (message: string, status = 400) => Response.json({ error: message }, { status });
const reply = (data: object) => Response.json(data, { headers: { "Cache-Control": "no-store" } });

export async function subscriptionCheckout(route: string, body: Record<string, unknown>, env: SubscriptionCheckoutEnv, hash: string | null) {
  const db = env.COMMERCE_DB;
  if (route === "verify" || route === "status") {
    if (!db || !hash) return invalid("Subscription checkout session not found.", 401);
    return readStatus(db, env, body, hash, route === "verify");
  }

  if (typeof body.pinCode !== "string" || !pinPattern.test(body.pinCode)) return invalid("Enter a valid delivery PIN code.");
  const planId = body.planId;
  if (typeof planId !== "string" || !Object.hasOwn(providerPlans, planId)) return invalid("Choose a subscription plan.");
  const pricing = await readPricing(env, route === "options");
  if (!pricing.fees.has(body.pinCode)) return route === "options"
    ? reply({ eligible: false, enabled: false })
    : invalid("Online subscription checkout is unavailable for this PIN.", 409);

  const plan = pricing.plans.find(item => item.id === planId);
  if (!plan) return unavailable();
  const product = pricing.products.find(item => item.id === plan.productId)!;
  const details = {
    planId: plan.id, drops: plan.drops, totalPaise: plan.amountPaise,
    subtotalPaise: plan.drops * product.milkPerDrop, deliveryFeePaise: plan.drops * product.deliveryPerDrop
  };
  const cycleCount = Number(env.SUBSCRIPTION_TOTAL_COUNT ?? 6);
  if (!db || env.CHECKOUT_ENABLED !== "true" || env.SUBSCRIPTIONS_ENABLED === "false" || !Number.isSafeInteger(cycleCount) || cycleCount < 1) {
    return route === "options" ? reply({ eligible: true, enabled: false, ...details }) : unavailable();
  }
  let config: ReturnType<typeof razorpayConfig>;
  try { config = razorpayConfig(env); }
  catch { return route === "options" ? reply({ eligible: true, enabled: false, ...details }) : unavailable(); }
  const tag = config.mode === "live" ? "LIVE" : "TEST";
  const mapping = providerPlans[planId as keyof typeof providerPlans];
  const providerPlanId = env[`RAZORPAY_${tag}_PLAN_${mapping.key}`] ?? (config.mode === "live" ? mapping.live : undefined);
  if (!config.webhookSecret || !providerPlanId || !/^plan_[A-Za-z0-9]+$/.test(providerPlanId)) {
    return route === "options" ? reply({ eligible: true, enabled: false, ...details }) : unavailable();
  }
  const validatePlan = async () => {
    const provider = await razorpay<{ id: string; period: string; interval: number; item: { amount: number; currency: string } }>(
      config, `plans/${providerPlanId}`
    );
    return provider.id === providerPlanId && provider.period === "weekly" && provider.interval === 4 &&
      provider.item?.amount === plan.amountPaise && provider.item?.currency === "INR";
  };
  if (route === "options") {
    const enabled = body.verifyPlan !== true || await validatePlan();
    return reply({ eligible: true, enabled, mode: config.mode, cycleCount, ...details });
  }
  if (route !== "create" || !hash) return invalid("Subscription checkout session not found.", 401);

  const contactName = typeof body.name === "string" ? body.name.trim() : "";
  const mapLocation = typeof body.mapLocation === "string" ? body.mapLocation.trim() : "";
  if (contactName.length < 2 || contactName.length > 100 || mapLocation.length > 160) {
    return invalid("Enter your full name and check any landmark you provided.");
  }
  const phone = typeof body.phone === "string" ? body.phone.trim().replace(/[\s-]/g, "").replace(/^(?:\+91|0091)/, "") : "";
  const address = fullDeliveryAddress(body.house, body.address);
  if (!/^[6-9]\d{9}$/.test(phone) || !address) {
    return invalid("Enter a valid mobile number and, for delivery, your house or flat and street address.");
  }
  if (body.totalPaise !== plan.amountPaise || body.cycleCount !== cycleCount || body.accepted !== true) {
    return invalid("Review the current price and billing schedule before continuing.", 409);
  }

  const existing = await checkoutByHash(db, hash);
  if (existing) {
    if (existing.plan_id !== plan.id || existing.pin !== body.pinCode || existing.address !== address ||
      existing.contact_phone !== "+91" + phone || (existing.contact_name !== null && existing.contact_name !== contactName) ||
      (existing.map_location !== null && existing.map_location !== mapLocation) || existing.agreed_paise !== plan.amountPaise || existing.cycle_count !== cycleCount) {
      return invalid("This session already has a different subscription request.", 409);
    }
    if (existing.provider_subscription_id && existing.expires_at > nowSeconds() && existing.mandate_status === "created") {
      return reply({ subscriptionId: existing.id, providerSubscriptionId: existing.provider_subscription_id, keyId: config.keyId });
    }
    return invalid("This subscription session already exists. Check its status before retrying.", 409);
  }

  if (!await validatePlan()) return unavailable();

  const id = crypto.randomUUID();
  const buyer = `subscriber-${id}`;
  const now = nowSeconds();
  const expiresAt = now + 1800;
  // A unique access hash claims the checkout before any provider mutation. An ambiguous
  // provider call keeps its claim so a retry cannot create another mandate.
  await db.batch([
    statement(db, "INSERT INTO customers (id,verified_contact,access_hash) VALUES (?,?,?)", buyer, buyer, hash),
    statement(db, "INSERT INTO customer_addresses (id,customer_id,pin,address) VALUES (?,?,?,?)", id, buyer, body.pinCode, address),
    statement(db, "INSERT OR IGNORE INTO subscription_plans (id,product_id,frequency,total_paise,provider_plan_id,active) VALUES (?,?,?,?,?,1)",
      plan.id, plan.productId, plan.frequency, plan.amountPaise, providerPlanId),
    statement(db, `INSERT INTO subscriptions (id,customer_id,address_id,plan_id,mandate_status,agreed_paise)
      SELECT ?,?,?,id,'CREATING',total_paise FROM subscription_plans WHERE id=? AND provider_plan_id=? AND total_paise=? AND active=1`,
      id, buyer, id, plan.id, providerPlanId, plan.amountPaise),
    statement(db, `INSERT INTO subscription_checkouts (subscription_id,contact_phone,cycle_count,accepted_at,expires_at,contact_name,map_location,delivery_fee_paise)
      VALUES (?,?,?,?,?,?,?,?)`, id, "+91" + phone, cycleCount, now, expiresAt, contactName, mapLocation || null, details.deliveryFeePaise)
  ]);
  if (config.mode === "live") await storeCheckoutAttribution(db, env, id, body.analyticsClient).catch(() => {});
  const provider = await razorpay<{ id: string; status: string; plan_id: string }>(config, "subscriptions", {
    plan_id: providerPlanId, total_count: cycleCount, quantity: 1, customer_notify: false, expire_by: expiresAt,
    notes: { hhb_subscription_id: id, hhb_plan_code: plan.id }
  });
  if (!/^sub_[A-Za-z0-9]+$/.test(provider.id) || provider.plan_id !== providerPlanId || provider.status !== "created") return unavailable();
  await statement(db, "UPDATE subscriptions SET provider_subscription_id=?,mandate_status=? WHERE id=?", provider.id, provider.status, id).run();
  return reply({ subscriptionId: id, providerSubscriptionId: provider.id, keyId: config.keyId });
}

function checkoutByHash(db: CommerceDb, hash: string) {
  return statement(db, `SELECT s.id,s.plan_id,s.provider_subscription_id,s.mandate_status,s.agreed_paise,
    a.pin,a.address,q.contact_phone,q.contact_name,q.map_location,q.cycle_count,q.expires_at
    FROM subscription_checkouts q JOIN subscriptions s ON s.id=q.subscription_id
    JOIN customers c ON c.id=s.customer_id JOIN customer_addresses a ON a.id=s.address_id
    WHERE c.access_hash=?`, hash).first<{
      id: string; plan_id: string; provider_subscription_id: string | null; mandate_status: string; agreed_paise: number;
      pin: string; address: string; contact_phone: string; contact_name: string | null; map_location: string | null; cycle_count: number; expires_at: number;
    }>();
}

async function readStatus(db: CommerceDb, env: SubscriptionCheckoutEnv, body: Record<string, unknown>, hash: string, verify: boolean) {
  const checkout = await checkoutByHash(db, hash);
  if (!checkout) return invalid("Subscription checkout session not found.", 401);
  const sub = await subscriptionBy(db, checkout.id);
  if (!sub) return unavailable();
  let mandateStatus = sub.mandate_status;
  if (sub.provider_subscription_id && (verify || mandateStatus === "created")) {
    const config = razorpayConfig(env);
    if (verify && (body.razorpay_subscription_id !== sub.provider_subscription_id ||
        typeof body.razorpay_payment_id !== "string" || !/^pay_[A-Za-z0-9]+$/.test(body.razorpay_payment_id) ||
        !await verifySignature(config.secret, `${body.razorpay_payment_id}|${sub.provider_subscription_id}`, body.razorpay_signature))) {
      return invalid("Subscription authorization could not be verified.", 401);
    }
    const actual = await verifySubscriptionProvider(config, sub);
    if (actual.id !== sub.provider_subscription_id || actual.plan_id !== sub.provider_plan_id) return unavailable();
    mandateStatus = actual.status;
    if (mandateStatus !== sub.mandate_status) await db.batch([
      statement(db, "UPDATE subscriptions SET mandate_status=? WHERE id=? AND mandate_status=?", mandateStatus, sub.id, sub.mandate_status),
      syncJob(db, "subscription", sub.id)
    ]);
    if (verify && typeof body.razorpay_payment_id === "string") {
      await reconcileSubscriptionPayment(db, config, sub, body.razorpay_payment_id).catch(() => {
        // Authorization can precede invoice settlement. Keep the first cycle pending for the webhook.
      });
    }
  }
  const funded = await statement(db, `SELECT id FROM subscription_cycles
    WHERE subscription_id=? AND start_date<=date('now','+330 minutes')
    AND end_date>date('now','+330 minutes') LIMIT 1`, checkout.id).first();
  if (funded && env.RAZORPAY_MODE === "live" && body.analyticsConsent === true &&
      body.confirmationPage === true && body.purchaseAcknowledged === true) {
    await acknowledgeBrowserPurchase(db, `sub-${checkout.id}`);
  }
  const purchase = funded && body.purchaseAcknowledged !== true && env.RAZORPAY_MODE === "live" && body.analyticsConsent === true &&
    (body.confirmationPage === true || !(await hasServerMeasurement(db, env, checkout.id)))
    ? await claimSubscriptionBrowserPurchase(db, checkout.id, body.confirmationPage === true).catch(() => undefined) : undefined;
  const checkoutReady = mandateStatus === "created" && !!sub.provider_subscription_id && checkout.expires_at > nowSeconds();
  return reply({
    mandateStatus: mandateStatus === "created" && !checkoutReady ? "expired" : mandateStatus, funded: Boolean(funded), purchase,
    ...(checkoutReady ? { checkout: { subscriptionId: sub.id, providerSubscriptionId: sub.provider_subscription_id, keyId: razorpayConfig(env).keyId } } : {})
  });
}
