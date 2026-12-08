import { test, expect } from "@playwright/test";
import { googleAddressFixture } from "./fixtures/address-autocomplete.js";
import { createHash, createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { calculateQuote, parsePricing, toPaise } from "../src/server/commerce/pricing.ts";
import { capturedPayment, razorpayConfig, verifySignature } from "../src/server/commerce/razorpay.ts";
import { cycleDates } from "../src/server/commerce/fulfilment.ts";
import { acknowledgeBrowserPurchase, claimOrderBrowserPurchase, claimSubscriptionBrowserPurchase, deliverCheckoutConversions, storeCheckoutAttribution } from "../src/server/commerce/checkout-measurement.ts";
import { recoverExpiredCheckoutStock } from "../src/server/commerce/checkout-recovery.ts";
import { reconcileOrder } from "../src/server/commerce/reconcile.ts";
import { onRequest } from "../functions/api/[[path]].ts";

const fixture = JSON.parse(readFileSync(new URL("fixtures/commerce-pricing.json", import.meta.url), "utf8"));

test("approved delivery is applied once to an immutable server-priced basket", () => {
  const pricing = parsePricing(fixture.pricing, fixture.approvedDelivery);
  const quote = calculateQuote(pricing, "411021", [
    { productId: "MILK-500", quantity: 1, unitPricePaise: 1 },
    { productId: "MILK-1L", quantity: 1, deliveryFeePaise: 0 }
  ]);
  expect(quote.items.map(item => item.unitPricePaise)).toEqual([26500, 40000]);
  expect(quote).toMatchObject({ subtotalPaise: 66500, deliveryFeePaise: 10800, totalPaise: 77300, requiresConfirmation: true });
  expect(calculateQuote(pricing, "411000", quote.items)).toBeNull();
  expect(calculateQuote(pricing, "41102", quote.items)).toBeNull();
  expect(() => calculateQuote(pricing, "411021", [{ productId: "PANEER-200", quantity: 1 }])).toThrow();
});

test("pricing rejects untrusted rows and validates subscription totals for every schedule", () => {
  const pricing = parsePricing(fixture.pricing, fixture.approvedDelivery);
  expect(pricing.plans.map(plan => plan.amountPaise)).toEqual([686000, 343000, 196000, 938000, 469000, 268000]);
  expect(() => parsePricing(fixture.pricing, [...fixture.approvedDelivery, ["411021", 109]])).toThrow();
  expect(() => parsePricing(fixture.pricing, [["pin_code","delivery_fee_inr"], ["bad", 100]])).toThrow();
  expect(() => parsePricing(fixture.pricing, [["pin_code","delivery_fee_inr"], ["411021", 0]])).toThrow();
  expect(() => toPaise(1.001)).toThrow();
  expect(toPaise(70.50)).toBe(7050);
  const changed = structuredClone(fixture.pricing);
  changed[9][7] = 6859;
  expect(() => parsePricing(changed, fixture.approvedDelivery)).toThrow();
});

test("signature verification distinguishes Razorpay flows and live credentials", async () => {
  const secret = "local-fixture";
  const sign = input => createHmac("sha256", secret).update(input).digest("hex");
  const order = "order_fixture|pay_fixture";
  const subscription = "pay_fixture|sub_fixture";
  await expect(verifySignature(secret, order, sign(order))).resolves.toBe(true);
  await expect(verifySignature(secret, subscription, sign(subscription))).resolves.toBe(true);
  await expect(verifySignature(secret, subscription, sign(order))).resolves.toBe(false);
  expect(() => razorpayConfig({ RAZORPAY_MODE: "live", RAZORPAY_LIVE_KEY_ID: "rzp_test_fixture", RAZORPAY_LIVE_KEY_SECRET: secret })).toThrow();
  expect(razorpayConfig({ RAZORPAY_MODE: "test", RAZORPAY_KEY_ID: "rzp_test_fixture", RAZORPAY_KEY_SECRET: secret }).keyId).toBe("rzp_test_fixture");
  expect(() => razorpayConfig({ COMMERCE_ENVIRONMENT: "production", RAZORPAY_MODE: "test", RAZORPAY_KEY_ID: "rzp_test_fixture", RAZORPAY_KEY_SECRET: secret })).toThrow();
  expect(capturedPayment({ status: "authorized", captured: false, order_id: "order_fixture", amount: 26500, currency: "INR" }, "order_fixture", 26500)).toBe(false);
});

test("paid subscription schedule spans 28 days with exactly 28, 14 or 8 entitlements", () => {
  const daily = cycleDates("2026-12-20", "daily");
  const alternate = cycleDates("2026-12-20", "alternate_days");
  expect(daily.endExclusive).toBe("2027-01-17");
  expect(daily.dates).toHaveLength(28);
  expect(alternate.dates).toHaveLength(14);
  expect(alternate.dates.at(-1)).toBe("2027-01-15");
  const twiceWeekly = cycleDates("2026-12-20", "twice_weekly");
  expect(twiceWeekly.endExclusive).toBe("2027-01-17");
  expect(twiceWeekly.dates).toEqual(["2026-12-20", "2026-12-23", "2026-12-27", "2026-12-30", "2027-01-03", "2027-01-06", "2027-01-10", "2027-01-13"]);
  expect(() => cycleDates("2027-02-29", "daily")).toThrow();
});

test("pricing outage and disabled or missing commerce bindings fail closed", async () => {
  const request = (path, body) => new Request(`https://hellohoneybunny.com/api/${path}`, body ? {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body)
  } : undefined);
  expect((await onRequest({ request: request("catalog"), env: {} })).status).toBe(503);
  expect((await onRequest({ request: request("delivery/check", { pinCode: "123" }), env: {} })).status).toBe(400);
  expect((await onRequest({ request: request("checkout/create-order", { quoteId: "x" }), env: {} })).status).toBe(503);
  const snapshot = { CHECKOUT_TEST_PRICING_SNAPSHOT: JSON.stringify(fixture) };
  const testCatalog = await onRequest({ request: request("catalog"), env: { ...snapshot, RAZORPAY_MODE: "test" } });
  expect(testCatalog.status).toBe(200);
  expect((await onRequest({ request: request("catalog"), env: { ...snapshot, RAZORPAY_MODE: "live" } })).status).toBe(503);
  expect((await onRequest({ request: request("catalog"), env: { ...snapshot, RAZORPAY_MODE: "test", COMMERCE_ENVIRONMENT: "production" } })).status).toBe(503);
});

test("approved D1 pricing is usable for checkout review without enabling production payments", async () => {
  const env = {
    COMMERCE_ENVIRONMENT: "production", RAZORPAY_MODE: "live",
    COMMERCE_APPROVED_PRICING_VERSION: "a".repeat(64),
    COMMERCE_DB: { prepare(sql) { return { bind() { return {
      async first() {
        if (sql.startsWith("INSERT INTO commerce_rate_limits")) return { requests: 1 };
        return { snapshot: JSON.stringify({ sheetPricing: fixture.pricing }) };
      },
      async all() { return { results: [{ pin: "411008", fee_paise: 4800 }] }; }
    }; } }; } }
  };
  const checkout = async pinCode => onRequest({ request: new Request("https://hellohoneybunny.com/api/checkout/guest-options", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ pinCode, productId: "MILK-500" })
  }), env });
  expect(await (await checkout("411008")).json()).toEqual({ enabled: false, subtotalPaise: 26500, deliveryFeePaise: 4800 });
  expect(await (await checkout("411000")).json()).toEqual({ enabled: false });
});

test("reconciliation stores one captured payment and survives a late failed event", async () => {
  const sqlite = new DatabaseSync(":memory:");
  for (const migration of ["0001_commerce", "0002_guest_checkout", "0003_instant_checkout_stock", "0006_checkout_recovery"]) {
    sqlite.exec(readFileSync(new URL(`../migrations/${migration}.sql`, import.meta.url), "utf8"));
  }
  sqlite.exec(`
    INSERT INTO customers(id,verified_contact) VALUES ('c','fixture');
    INSERT INTO pricing_versions VALUES ('v','{}',1);
    INSERT INTO quotes(id,customer_id,pin,pricing_version,items,subtotal_paise,delivery_paise,total_paise,expires_at)
      VALUES ('q','c','411021','v','[]',26500,10800,37300,1000);
    INSERT INTO orders(id,quote_id,customer_id,provider_order_id,total_paise,fulfilment_status)
      VALUES ('o','q','c','order_fixture',37300,'AWAITING_PAYMENT');
  `);
  const db = {
    prepare(sql) {
      const stmt = sqlite.prepare(sql);
      let args = [];
      return {
        bind(...values) { args = values; return this; },
        async run() { return { meta: stmt.run(...args) }; },
        async first() { return stmt.get(...args) ?? null; }
      };
    },
    async batch(batch) {
      sqlite.exec("BEGIN");
      try {
        for (const item of batch) await item.run();
        sqlite.exec("COMMIT");
      } catch (error) {
        sqlite.exec("ROLLBACK");
        throw error;
      }
    }
  };
  const order = sqlite.prepare("SELECT * FROM orders").get();
  const payment = { id: "pay_fixture", order_id: "order_fixture", currency: "INR", amount: 37300, created_at: 1 };
  await reconcileOrder(db, order, { ...payment, status: "authorized", captured: false });
  expect(sqlite.prepare("SELECT count(*) AS n FROM payments").get().n).toBe(0);
  await reconcileOrder(db, order, { ...payment, status: "captured", captured: true });
  await reconcileOrder(db, order, { ...payment, status: "captured", captured: true });
  await reconcileOrder(db, order, { ...payment, status: "failed", captured: false });
  expect(sqlite.prepare("SELECT count(*) AS n FROM payments").get().n).toBe(1);
  expect(sqlite.prepare("SELECT payment_status,fulfilment_status FROM orders").get()).toEqual({ payment_status: "CAPTURED", fulfilment_status: "CONFIRMED" });
  await reconcileOrder(db, order, { ...payment, status: "captured", captured: true, amount_refunded: 1000 });
  expect(sqlite.prepare("SELECT payment_status FROM orders").get().payment_status).toBe("PARTIALLY_REFUNDED");
  expect(sqlite.prepare("SELECT count(*) AS n FROM sync_jobs").get().n).toBe(2);
  sqlite.close();
});

test("inventory and expiry reservations are enforced transactionally", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync(new URL("../migrations/0001_commerce.sql", import.meta.url), "utf8"));
  db.exec(`
    INSERT INTO customers(id,verified_contact) VALUES ('test','fixture');
    INSERT INTO routes VALUES ('route','Test',1);
    INSERT INTO customer_addresses VALUES ('a','test','411021','fixture','route');
    INSERT INTO delivery_runs VALUES ('run','route','2099-01-01',1,0);
    INSERT INTO pricing_versions VALUES ('pv','{}',1);
    INSERT INTO inventory_batches VALUES ('b','MILK-500',1,0,4102444800);
    INSERT INTO quotes(id,customer_id,address_id,pin,pricing_version,items,subtotal_paise,delivery_paise,total_paise,expires_at)
      VALUES ('q1','test','a','411021','pv','[]',26500,10800,37300,1),
             ('q2','test','a','411021','pv','[]',26500,10800,37300,1);
    INSERT INTO reservations VALUES ('q1','b',1);
    UPDATE quotes SET approved_at=1,run_id='run' WHERE id='q1';
  `);
  expect(() => db.exec("INSERT INTO reservations VALUES ('q2','b',1)")).toThrow();
  expect(() => db.exec("UPDATE quotes SET approved_at=1,run_id='run' WHERE id='q2'")).toThrow();
  db.exec("DELETE FROM reservations WHERE quote_id='q1'; UPDATE quotes SET approved_at=NULL,run_id=NULL WHERE id='q1';");
  expect(db.prepare("SELECT reserved FROM inventory_batches").get().reserved).toBe(0);
  expect(db.prepare("SELECT reserved FROM delivery_runs").get().reserved).toBe(0);
  db.close();
});

test("listed PIN opens Razorpay directly after choosing fulfilment", async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem("hhb_consent_v2", '{"analytics":true,"advertising":true,"personalization":false}');
    window.Razorpay = class {
      constructor(options) { this.options = options; }
      on() {}
      open() {
        window.__paymentOpened = { order: this.options.order_id, amount: this.options.amount,
          prefill: this.options.prefill, readonly: this.options.readonly, image: this.options.image };
        window.__paymentAttempts = (window.__paymentAttempts ?? 0) + 1;
        if (window.__paymentAttempts === 1) { this.options.modal.ondismiss(); return; }
        void this.options.handler({ razorpay_payment_id: "pay_fixture", razorpay_order_id: this.options.order_id, razorpay_signature: "fixture" });
      }
    };
  });
  await page.route(/google(tagmanager|analytics)\.com/, route => route.abort());
  await page.route("**/api/delivery-estimate?pin=411008", route => route.fulfill({ json: { feePaise: 4800 } }));
  await page.route("**/api/checkout/guest-options", route => route.fulfill({
    json: { enabled: true, instant: true, subtotalPaise: 26500, deliveryFeePaise: 4800 }
  }));
  const quote = {
    requestId: "preview_request", method: "courier", subtotalPaise: 26500, deliveryFeePaise: 0, totalPaise: 26500,
    state: "approved", instant: true, paymentStatus: "UNPAID", handoverAt: null
  };
  let access;
  let checkoutEvents = [];
  let purchaseClaimed = false;
  await page.route("**/api/checkout/guest-request", route => {
    access = route.request().headers().authorization;
    expect(access).toMatch(/^Bearer [a-f0-9]{64}$/);
    expect(route.request().postDataJSON()).toEqual({
      pinCode: "411008", productId: "MILK-500", quantity: 1, method: "courier", firstName: "Fixture", lastName: "Customer", email: "buyer@example.com", phone: "9990000000", expectedTotalPaise: 26500,
      orderAttribution: { analytics: true, advertising: true, campaign: {
        utm_source: "Google", utm_medium: "CPC", utm_campaign: "Fresh Milk", utm_content: "Pune West",
        utm_term: "goat milk", placement: "example.com", gclid: "GoogleClick-fixture", gbraid: "IosBraid-fixture", fbclid: "MetaClick_fixture"
      } }
    });
    return route.fulfill({ json: quote });
  });
  await page.route("**/api/checkout/guest-status", route => {
    expect(route.request().headers().authorization).toBe(access);
    if (!route.request().postDataJSON().confirmationPage) {
      return route.fulfill({ json: { ...quote, state: "approved", handoverAt: 1800000000 } });
    }
    const purchase = purchaseClaimed ? undefined : {
      transaction_id: "fixture", currency: "INR", value: 265, shipping: 0, shipping_tier: "courier",
      razorpay_order_id: "order_verified", razorpay_payment_id: "pay_verified",
      items: [{ item_id: "MILK-500", quantity: 1, price: 265 }]
    };
    purchaseClaimed = true;
    return route.fulfill({ json: { ...quote, state: "recorded", paymentStatus: "CAPTURED", handoverAt: 1800000000,
      pickupMap: "https://maps.app.goo.gl/Fixture", pickupAddress: "12 Test Road, Pune", purchase } });
  });
  await page.route("**/api/checkout/create-order", route => {
    expect(route.request().postDataJSON()).toEqual({ quoteId: "preview_request" });
    return route.fulfill({ json: { orderId: "fixture", providerOrderId: "order_fixture", keyId: "rzp_test_fixture", amount: 26500, currency: "INR",
      checkoutContact: { name: "Fixture Customer", email: "buyer@example.com", contact: "+919990000000" } } });
  });
  await page.route("**/api/checkout/verify", async route => {
    expect(route.request().postDataJSON()).toMatchObject({ razorpay_order_id: "order_fixture", razorpay_payment_id: "pay_fixture" });
    checkoutEvents = await page.evaluate(() => (window.hhbGoogleLayer ?? window.dataLayer).filter(e => e[0] === "event").map(e => Array.from(e)));
    expect(await page.evaluate(() => window.__paymentOpened)).toEqual({
      order: "order_fixture", amount: 26500, image: "https://hellohoneybunny.com/assets/brand/payment-logo.png",
      prefill: { name: "Fixture Customer", email: "buyer@example.com", contact: "+919990000000" }, readonly: { email: true }
    });
    return route.fulfill({ json: { status: "CAPTURED", paymentType: "upi" } });
  });

  await page.goto("/try-fresh-goat-milk-in-pune?utm_source=Google&utm_medium=CPC&utm_campaign=Fresh+Milk&utm_content=Pune+West&utm_term=goat+milk&placement=example.com&gclid=GoogleClick-fixture&gbraid=IosBraid-fixture&fbclid=MetaClick_fixture&pin=411008");
  await expect(page.locator('meta[name="robots"]')).toHaveAttribute("content", "noindex, follow");
  await page.getByLabel("Delivery PIN code").fill("411008");
  await expect(page.getByRole("button", { name: "Continue to checkout" })).toBeVisible();
  await expect(page.locator("#trial-pack-price")).toHaveText("₹265");
  await expect(page.locator("#trial-form")).not.toContainText(/₹48|₹313/);
  await page.getByRole("button", { name: "Continue to checkout" }).click();
  const box = page.locator("#trial-online-payment");
  await expect(box).toBeVisible();
  await box.getByRole("button", { name: "Back to pack" }).click();
  await page.getByRole("button", { name: "Continue to checkout" }).click();
  await expect(box).toBeVisible();
  await expect(box).not.toContainText("Safe payment through Razorpay.");
  await expect(box).toContainText(/Estimated (today|later today|tomorrow|within 2 hours)/);
  await expect(box.locator("[data-active-total]")).toHaveText("₹313");
  await expect(box.getByLabel("Delivery address", { exact: true })).toBeVisible();
  await expect(box.getByLabel("House name or house/flat number")).toHaveJSProperty("required", true);
  await expect(box.getByLabel("Mobile number")).toHaveJSProperty("required", true);
  for (const width of [320, 768, 1024, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    const panelBounds = await box.boundingBox();
    for (const field of ["First name", "Last name", "Email address", "Mobile number"]) {
      const bounds = await box.getByLabel(field, { exact: true }).boundingBox();
      expect(bounds.x).toBeGreaterThanOrEqual(panelBounds.x);
      expect(bounds.x + bounds.width).toBeLessThanOrEqual(panelBounds.x + panelBounds.width);
    }
  }
  await box.getByRole("radio", { name: /pick it up/i }).check();
  await expect(box).toContainText("Baner, Pune");
  await expect(box.locator("[data-active-total]")).toHaveText("₹265");
  await box.getByRole("radio", { name: /book your own porter/i }).check();
  await expect(box.locator("[data-active-total]")).toHaveText("₹265");
  await expect(box.getByLabel("Delivery address", { exact: true })).toBeHidden();
  await expect(box.getByLabel("House name or house/flat number")).toBeDisabled();
  await expect(box.locator('a[href*="wa.me"]')).toHaveCount(0);
  await expect(box.getByRole("button", { name: /WhatsApp/i })).toHaveCount(0);
  await expect(box.getByLabel("First name")).toHaveJSProperty("required", true);
  await expect(box.getByLabel("Last name")).toHaveJSProperty("required", true);
  await expect(box.getByLabel("Email address")).toHaveJSProperty("required", true);
  await expect(box.getByRole("link", { name: "Privacy notice", exact: true })).toBeVisible();
  await box.getByLabel("First name").fill("Fixture");
  await box.getByLabel("Last name").fill("Customer");
  await box.getByLabel("Email address").fill("buyer@example.com");
  await box.getByLabel("Mobile number").fill("9990000000");
  await expect(box.getByRole("button", { name: "Check availability" })).toBeHidden();
  expect(await page.evaluate(() => window.dataLayer.some(e => e.event === "begin_checkout"))).toBe(false);
  await expect(box.getByRole("link", { name: "Order help, cancellations and refunds" })).toHaveAttribute("target", "_blank");
  await page.evaluate(() => {
    document.querySelector("#trial-payment-form").addEventListener("submit", event => {
      window.dataLayer.push({ event: "gtm.formSubmit", "gtm.element": event.target,
        "gtm.elementId": event.target.id, "gtm.elementText": event.target.textContent });
    }, { capture: true, once: true });
  });
  await box.getByRole("button", { name: "Pay Now" }).click();
  await expect(box.getByRole("status").last()).toContainText("Payment window closed");
  const builtInClickContext = await page.evaluate(() => {
    const entries = window.dataLayer;
    const begin = entries.findIndex(entry => entry.event === "begin_checkout");
    const context = entries.slice(0, begin).findLast(entry => entry["gtm.elementText"] !== undefined);
    return { text: context["gtm.elementText"], element: context["gtm.element"].tagName, id: context["gtm.elementId"] };
  });
  expect(builtInClickContext).toEqual({ text: "Pay Now", element: "BUTTON", id: "trial-payment-request" });
  const checkoutLayer = await page.evaluate(() => {
    const layer = window.dataLayer;
    return Object.fromEntries(["add_to_cart", "begin_checkout"].map(name => {
      const index = layer.findIndex(entry => entry.event === name);
      return [name, {
        reset: layer[index - 1], payload: layer[index],
        customEventCount: layer.filter(entry => entry.event === name).length,
        mirroredCommandCount: layer.filter(entry => entry[0] === "event" && entry[1] === name).length
      }];
    }));
  });
  for (const event of Object.values(checkoutLayer)) {
    expect(event.reset).toEqual({ ecommerce: null });
    expect(event.payload).toMatchObject({
      ga4_delivery: "site",
      ecommerce: { value: 265, currency: "INR", items: [{ item_id: "MILK-500", quantity: 1, price: 265 }] }
    });
    expect(event.customEventCount).toBe(1);
    expect(event.mirroredCommandCount).toBe(0);
    expect(event.payload.items).toBeUndefined();
    expect(event.payload.ecommerce).not.toHaveProperty("coupon");
  }
  const cartReference = checkoutLayer.add_to_cart.payload.ecommerce.transaction_id;
  expect(cartReference).toMatch(/^cart-[a-f0-9-]{36}$/);
  expect(checkoutLayer.add_to_cart.payload.ecommerce).toEqual({
    transaction_id: cartReference, value: 265, currency: "INR",
    items: [{ item_id: "MILK-500", item_name: "Fresh Goat Milk", item_variant: "500 ml", price: 265, quantity: 1 }]
  });
  expect(checkoutLayer.begin_checkout.payload.checkout_reference).toBe(cartReference);
  await expect(box.getByRole("button", { name: "Change pack" })).toBeEnabled();
  await box.getByRole("button", { name: "Pay Now" }).click();
  await expect(page).toHaveURL(/checkout-success\/collection$/);
  await expect(page.getByRole("heading", { name: "Payment successful" })).toBeVisible();
  await expect(page.getByText(/confirm your handover time by phone or WhatsApp/)).toBeVisible();
  await expect(page.getByRole("link", { name: "Open in Google Maps" })).toHaveAttribute("href", "https://maps.app.goo.gl/Fixture");
  await expect(page.getByText("12 Test Road, Pune")).toBeVisible();
  await page.evaluate(() => {
    Object.defineProperty(navigator.clipboard, "writeText", { configurable: true, value: async text => { window.copiedLocation = text; } });
  });
  await page.getByRole("button", { name: "Copy map link" }).click();
  expect(await page.evaluate(() => window.copiedLocation)).toBe("https://maps.app.goo.gl/Fixture");
  await page.getByRole("button", { name: "Copy address" }).click();
  expect(await page.evaluate(() => window.copiedLocation)).toBe("12 Test Road, Pune");
  const successEvents = await page.evaluate(() => (window.hhbGoogleLayer ?? window.dataLayer).filter(e => e[0] === "event").map(e => Array.from(e)));
  const events = [...checkoutEvents, ...successEvents];
  expect(checkoutEvents.map(entry => entry[1])).toEqual(["page_view", "add_to_cart", "begin_checkout"]);
  expect(successEvents.map(entry => entry[1])).toEqual(["purchase"]);
  expect(events.find(entry => entry[1] === "begin_checkout")[2]).toMatchObject({ click_text: "Pay Now" });
  expect(events.find(entry => entry[1] === "purchase")[2]).toMatchObject({
    shipping: 0, transaction_id: "fixture", razorpay_order_id: "order_verified", razorpay_payment_id: "pay_verified"
  });
  const attribution = events.find(entry => entry[1] === "purchase")[2];
  const campaignUrl = new URL(attribution.page_location);
  expect(campaignUrl.pathname).toBe("/checkout-success/collection");
  const campaign = {
    utm_source: "Google", utm_medium: "CPC", utm_campaign: "Fresh Milk", utm_content: "Pune West",
    utm_term: "goat milk", placement: "example.com"
  };
  expect(Object.fromEntries(campaignUrl.searchParams)).toEqual({ ...campaign, gclid: "GoogleClick-fixture", gbraid: "IosBraid-fixture" });
  expect(JSON.stringify(events)).not.toMatch(/MetaClick_fixture|Fixture Customer|buyer@example.com|9990000000/);
  for (const name of ["add_to_cart", "begin_checkout", "purchase"]) {
    expect(events.filter(entry => entry[1] === name).map(entry => entry[2])).toEqual(
      expect.arrayContaining([expect.objectContaining({ ...campaign, ad_placement: campaign.placement })])
    );
  }
  expect(events.find(entry => entry[1] === "add_to_cart")[2]).toHaveProperty("element_placement");
  const purchaseLayer = await page.evaluate(() => {
    const index = window.dataLayer.findIndex(entry => entry.event === "purchase");
    return { clear: window.dataLayer[index - 1], purchases: window.dataLayer.filter(entry => entry.event === "purchase"), commands: window.dataLayer.filter(entry => entry[0] === "event" && entry[1] === "purchase").length };
  });
  expect(purchaseLayer.clear).toEqual({ ecommerce: null });
  expect(purchaseLayer.commands).toBe(0);
  expect(purchaseLayer.purchases).toMatchObject([{
    event: "purchase", ga4_delivery: "site", checkout_reference: cartReference,
    razorpay_order_id: "order_verified", razorpay_payment_id: "pay_verified",
    ad_click_ids: { gclid: "GoogleClick-fixture", gbraid: "IosBraid-fixture", fbclid: "MetaClick_fixture" },
    ecommerce: { transaction_id: "fixture", value: 265, currency: "INR", shipping: 0,
      items: [{ item_id: "MILK-500", quantity: 1, price: 265 }] }
  }]);
  expect(purchaseLayer.purchases[0].items).toBeUndefined();
  expect(JSON.stringify(events)).not.toMatch(/411008|9990000000|preview_request|pay_fixture|order_fixture/);
  await page.reload();
  await expect(page.getByRole("heading", { name: "Payment successful" })).toBeVisible();
  expect(await page.evaluate(() => window.dataLayer.some(e => e.event === "purchase" || e[0] === "event" && e[1] === "purchase"))).toBe(false);
  await page.getByRole("link", { name: "Back to the buying page" }).click();
  await expect(page.getByRole("button", { name: "Check delivery PIN code" })).toBeVisible();
});

test("delivery confirmation shows its own next steps and sends one verified purchase", async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem("hhb_consent_v2", JSON.stringify({ analytics: true }));
    sessionStorage.setItem("hhb_checkout_session_confirmed", "fixture-access");
  });
  await page.route(/google(tagmanager|analytics)\.com/, route => route.abort());
  let claimed = false;
  await page.route("**/api/checkout/guest-status", route => {
    const first = !claimed;
    claimed = true;
    return route.fulfill({ json: { paymentStatus: "CAPTURED", method: "delivery", totalPaise: 508, requestId: "delivery-fixture",
      purchase: first ? { transaction_id: "delivery-fixture", value: 4, amount_paid: 5.08, currency: "INR",
        coupon: "TESTDISCOUNT", shipping: 1.08, shipping_tier: "delivery", payment_type: "upi",
        items: [{ item_id: "MILK-1L", item_name: "Fresh Goat Milk", quantity: 1, price: 4 }] } : undefined } });
  });
  await page.goto("/checkout-success/delivery");
  await expect(page.getByText(/We’ll call or WhatsApp you shortly/)).toBeVisible();
  await expect(page.getByText("₹5.08", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Copy address" })).toBeHidden();
  await page.getByRole("button", { name: "Check order details" }).click();
  await expect(page.getByRole("button", { name: "Check order details" })).toBeEnabled();
  const measurement = await page.evaluate(() => ({
    purchases: window.dataLayer.filter(entry => entry.event === "purchase"),
    ga4: [...window.hhbGoogleLayer].filter(entry => entry[0] === "event" && entry[1] === "purchase").map(entry => entry[2])
  }));
  expect(measurement.purchases).toHaveLength(1);
  expect(measurement.purchases[0].ecommerce).toEqual({
    transaction_id: "delivery-fixture", value: 5.08, currency: "INR", coupon: "TESTDISCOUNT",
    items: [{ item_id: "MILK-1L", item_name: "Fresh Goat Milk", quantity: 1, price: 4 }],
    shipping: 1.08, shipping_tier: "delivery", payment_type: "upi"
  });
  expect(measurement.purchases[0]).not.toHaveProperty("amount_paid");
  expect(measurement.ga4).toHaveLength(1);
  expect(measurement.ga4[0]).toMatchObject({ value: 4, amount_paid: 5.08, shipping: 1.08, coupon: "TESTDISCOUNT" });
});

test("purchase click IDs are removed when advertising consent is off", async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem("hhb_consent_v2", JSON.stringify({ analytics: true, advertising: false, personalization: false }));
    sessionStorage.setItem("hhb_checkout_campaign", JSON.stringify({
      search: "?utm_source=google&gclid=SavedGoogleClick&fbclid=SavedMetaClick", time: Date.now()
    }));
  });
  await page.route(/google(tagmanager|analytics)\.com/, route => route.abort());
  await page.goto("/checkout-success");
  expect(await page.evaluate(() => window.hhbAnalytics.checkoutAdClicks())).toEqual({});
  const attribution = await page.evaluate(() => window.hhbAnalytics.checkoutOrderAttribution());
  expect(attribution.campaign).toEqual({ utm_source: "google" });
});

test("the quantity selector follows live pack stock without making a purchase", async ({ page }) => {
  await page.route(/google(tagmanager|analytics)\.com/, route => route.abort());
  let stock = { "MILK-500": 15, "MILK-1L": 3 };
  await page.route("**/api/checkout/stock", route => route.fulfill({ json: { stock } }));
  await page.goto("/try-fresh-goat-milk-in-pune");
  const quantity = page.getByLabel("Quantity", { exact: true });
  await expect(quantity.locator("option")).toHaveCount(15);
  await quantity.selectOption("15");
  stock = { ...stock, "MILK-500": 14 };
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(quantity.locator("option")).toHaveCount(14);
  await expect(quantity).toHaveValue("14");
  await expect(page.locator("#trial-pack-price")).toHaveText("₹3,710");

  await page.getByRole("radio", { name: "1 litre", exact: true }).check();
  await expect(quantity).toHaveValue("3");
  await expect(quantity.locator("option")).toHaveCount(3);
  stock = { ...stock, "MILK-1L": 0 };
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(quantity).toBeDisabled();
  await expect(page.getByText("This pack is sold out. Choose another size or a subscription.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Pickup or own Porter" })).toBeDisabled();
  await page.getByRole("radio", { name: "500 ml", exact: true }).check();
  await expect(quantity).toHaveValue("1");
  await expect(page.getByRole("button", { name: "Pickup or own Porter" })).toBeEnabled();
});

test("closing Razorpay on a processing checkout lets a shopper reselect a pack", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.addInitScript(() => {
    sessionStorage.setItem("hhb_checkout_session", "fixture".repeat(8));
    window.Razorpay = class {
      constructor(options) { this.options = options; }
      on() {}
      open() { this.options.modal.ondismiss(); }
    };
  });
  const quote = {
    requestId: "fixture", state: "approved", paymentStatus: "PROCESSING", instant: true, method: "pickup",
    subtotalPaise: 26500, deliveryFeePaise: 0, totalPaise: 26500
  };
  let refreshed = false;
  let authorized = false;
  await page.route("**/api/checkout/guest-status", route => {
    const refresh = route.request().postDataJSON().refreshPayment === true;
    refreshed ||= refresh;
    return route.fulfill({ json: { ...quote, paymentStatus: refresh && authorized ? "AUTHORIZED" : "PROCESSING" } });
  });
  await page.route("**/api/checkout/create-order", route => route.fulfill({
    json: { orderId: "fixture", providerOrderId: "order_fixture", keyId: "rzp_test_fixture", amount: 26500, currency: "INR" }
  }));
  await page.goto("/try-fresh-goat-milk-in-pune");
  const checkout = page.getByRole("region", { name: "Checkout", exact: true });
  await checkout.getByRole("button", { name: "Pay Now" }).click();
  const changePack = checkout.getByRole("button", { name: "Change pack" });
  await expect(changePack).toBeFocused();
  await changePack.press("Enter");
  await expect(checkout).toBeHidden();
  await expect(page.getByRole("radio", { name: "500 ml", exact: true })).toBeFocused();
  await page.getByRole("radio", { name: "1 litre", exact: true }).check();
  await expect(page.locator("#trial-pack-price")).toHaveText("₹400");
  expect(refreshed).toBe(true);
  expect(await page.evaluate(() => sessionStorage.getItem("hhb_checkout_session"))).toBeNull();

  authorized = true;
  await page.reload();
  await checkout.getByRole("button", { name: "Pay Now" }).click();
  await changePack.click();
  await expect(checkout.getByRole("status").last()).toContainText("Payment is awaiting verification");
  await expect(changePack).toBeHidden();
  await expect(checkout.getByRole("button", { name: "Check status" })).toBeVisible();
});

test("unlisted PIN keeps WhatsApp and a listed PIN can review prices with payments disabled", async ({ page }) => {
  await page.route(/google(tagmanager|analytics)\.com/, route => route.abort());
  await page.route("**/api/delivery-estimate?pin=411021", route => route.fulfill({ json: { feePaise: null } }));
  await page.route("**/api/delivery-estimate?pin=411008", route => route.fulfill({ json: { feePaise: 4800 } }));
  await page.route("**/api/checkout/guest-options", route => route.fulfill({ json: route.request().postDataJSON().pinCode === "411021" ? { enabled: false, deliveryAvailable: false } : { enabled: false, subtotalPaise: 26500, deliveryFeePaise: 4800 } }));
  await page.goto("/try-fresh-goat-milk-in-pune");
  await page.getByLabel("Delivery PIN code").fill("411021");
  await expect(page.getByRole("button", { name: "Ask on WhatsApp" })).toBeVisible();
  await expect(page.locator("#trial-pack-price")).toHaveText("₹265");
  await page.getByLabel("Delivery PIN code").fill("411008");
  await page.getByRole("button", { name: "Continue to checkout" }).click();
  await expect(page.locator("#trial-payment-status")).toContainText("Online payment is temporarily unavailable");
  await expect(page.locator("[data-active-total]")).toHaveText("₹313");
  await page.getByRole("radio", { name: /book your own Porter/i }).check();
  await expect(page.locator("[data-active-total]")).toHaveText("₹265");
  await expect(page.locator("#trial-online-payment").getByLabel("Mobile number")).toBeHidden();
  await expect(page.getByRole("button", { name: "Pay Now" })).toBeHidden();
  await expect(page).toHaveURL(/try-fresh-goat-milk-in-pune$/);
});

test("quote status is restricted to its owner and reports expiry", async () => {
  const { createHash } = await import("node:crypto");
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync(new URL("../migrations/0001_commerce.sql", import.meta.url), "utf8"));
  const owner = "fixture_owner_code_never_valid_in_production";
  const other = "fixture_other_code_never_valid_in_production";
  const addCustomer = db.prepare("INSERT INTO customers VALUES (?,?,?)");
  addCustomer.run("owner", "owner-fixture", createHash("sha256").update(owner).digest("hex"));
  addCustomer.run("other", "other-fixture", createHash("sha256").update(other).digest("hex"));
  db.exec(`
    INSERT INTO pricing_versions VALUES ('v','{}',1);
    INSERT INTO quotes (id,customer_id,pin,pricing_version,items,subtotal_paise,delivery_paise,total_paise,expires_at)
    VALUES ('q','owner','411021','v','[{"productId":"MILK-500","quantity":1}]',26500,10800,37300,unixepoch()+900);
  `);
  const binding = { prepare(sql) {
    return { bind(...values) { return { async first() { return db.prepare(sql).get(...values) ?? null; } }; } };
  } };
  const getQuote = access => onRequest({ request: new Request("https://hellohoneybunny.com/api/checkout/quote-status", {
    method: "POST",
    headers: { Authorization: `Bearer ${access}`, "Content-Type": "application/json" },
    body: JSON.stringify({ quoteId: "q" })
  }), env: { CHECKOUT_ENABLED: "true", COMMERCE_DB: binding } });
  expect((await getQuote(other)).status).toBe(404);
  const pending = await getQuote(owner);
  expect(await pending.json()).toMatchObject({ subtotalPaise: 26500, deliveryFeePaise: 10800, totalPaise: 37300, state: "pending" });
  db.exec("UPDATE quotes SET expires_at=unixepoch()-1 WHERE id='q'");
  expect(await (await getQuote(owner)).json()).toMatchObject({ state: "expired" });
  db.close();
});

test("guest checkout reserves inventory and sends only the server-approved amount to Razorpay", async () => {
  const { createHash, generateKeyPairSync } = await import("node:crypto");
  const db = new DatabaseSync(":memory:");
  for (const migration of ["0001_commerce", "0002_guest_checkout", "0003_instant_checkout_stock", "0004_subscription_checkout", "0005_subscription_delivery_details", "0006_checkout_recovery", "0007_subscription_delivery_measurement", "0009_checkout_hold_quantities", "0010_dispatch_payment_methods"]) {
    db.exec(readFileSync(new URL(`../migrations/${migration}.sql`, import.meta.url), "utf8"));
  }
  const now = Math.floor(Date.now() / 1000);
  const handover = now + 1800;
  const date = new Date((handover + 19800) * 1000).toISOString().slice(0, 10);
  db.exec(`
    INSERT INTO customers VALUES ('buyer','+919990000000',NULL);
    INSERT INTO routes VALUES ('route','Collection fixture',1);
    INSERT INTO customer_addresses VALUES ('address','buyer','411021','Test address','route');
    INSERT INTO delivery_runs VALUES ('run','route','${date}',2,0);
  `);
  const sqliteStatement = (sql, values) => ({
    async first() { return db.prepare(sql).get(...values) ?? null; },
    async all() { return { results: db.prepare(sql).all(...values) }; },
    async run() { return { meta: { changes: db.prepare(sql).run(...values).changes } }; },
    execute: () => db.prepare(sql).run(...values)
  });
  const binding = {
    prepare: sql => ({ bind: (...values) => sqliteStatement(sql, values) }),
    async batch(commands) {
      db.exec("BEGIN");
      try { commands.forEach(command => command.execute()); db.exec("COMMIT"); }
      catch (error) { db.exec("ROLLBACK"); throw error; }
    }
  };
  const admin = "admin_fixture_access_code_for_test_only";
  const guest = "guest_fixture_access_code_for_test_only";
  const other = "other_fixture_access_code_for_test_only";
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" } });
  const env = {
    COMMERCE_DB: binding, COMMERCE_LIMITER: { limit: async () => ({ success: true }) }, CHECKOUT_ENABLED: "true", COMMERCE_ADMIN_TOKEN_HASH: createHash("sha256").update(admin).digest("hex"),
    GOOGLE_SHEETS_DELIVERY_RATES_ID: "fixture", GOOGLE_PRICING_PRIVATE_KEY: privateKey, GOOGLE_PRICING_CLIENT_EMAIL: "fixture@example.com",
    RAZORPAY_MODE: "test", RAZORPAY_TEST_KEY_ID: "rzp_test_fixture", RAZORPAY_TEST_KEY_SECRET: "fake-secret", RAZORPAY_TEST_WEBHOOK_SECRET: "fake-hook",
    RAZORPAY_TEST_PLAN_500_ALTERNATE: "plan_fixture"
  };
  const nativeFetch = globalThis.fetch;
  const providerCalls = [];
  const mandateCalls = [];
  const conversionCalls = [];
  globalThis.fetch = async (url, init) => {
    if (url.startsWith("https://oauth2.googleapis.com/")) return Response.json({ access_token: "fixture" });
    if (url.startsWith("https://sheets.googleapis.com/")) return Response.json({ valueRanges: [
      { values: fixture.pricing }, { values: fixture.approvedDelivery }
    ] });
    if (url === "https://api.razorpay.com/v1/orders") {
      const body = JSON.parse(init.body);
      providerCalls.push(body);
      return Response.json({ id: ["order_abc", "order_def", "order_coupon", "order_deliveryCoupon"][providerCalls.length - 1], amount: body.amount, currency: body.currency });
    }
    if (url === "https://api.razorpay.com/v1/payments/pay_abc") {
      return Response.json({ id: "pay_abc", order_id: "order_abc", amount: 26500, currency: "INR", status: "captured", captured: true, created_at: now });
    }
    if (url === "https://api.razorpay.com/v1/orders/order_def/payments?count=100") {
      return Response.json({ count: 0, items: [] });
    }
    if (url.startsWith("https://www.google-analytics.com/mp/collect?")) {
      conversionCalls.push(JSON.parse(init.body));
      return new Response(null, { status: 204 });
    }
    if (url === "https://api.razorpay.com/v1/orders/order_abc/payments") {
      return Response.json({ items: [{ id: "pay_failed", order_id: "order_abc", amount: 26500, currency: "INR", status: "failed", captured: false, created_at: now }] });
    }
    if (url === "https://api.razorpay.com/v1/plans/plan_fixture") {
      return Response.json({ id: "plan_fixture", period: "weekly", interval: 4, item: { amount: 343000, currency: "INR" } });
    }
    if (url === "https://api.razorpay.com/v1/subscriptions") {
      mandateCalls.push(JSON.parse(init.body));
      return Response.json({ id: "sub_fixture", status: "created", plan_id: "plan_fixture" });
    }
    if (url === "https://api.razorpay.com/v1/subscriptions/sub_fixture") {
      return Response.json({ id: "sub_fixture", status: "active", plan_id: "plan_fixture" });
    }
    if (url === "https://api.razorpay.com/v1/payments/pay_subscription") {
      return Response.json({ id: "pay_subscription", invoice_id: "inv_fixture", amount: 343000, currency: "INR",
        status: "captured", captured: true, created_at: now });
    }
    if (url === "https://api.razorpay.com/v1/invoices/inv_fixture") {
      return Response.json({ subscription_id: "sub_fixture", payment_id: "pay_subscription", amount: 343000, currency: "INR",
        status: "paid", billing_start: now, billing_end: now + 28 * 86400 });
    }
    throw new Error("Unexpected network request");
  };
  const send = (path, access, payload) => onRequest({
    request: new Request(`https://hellohoneybunny.com/api/${path}`, {
      method: payload ? "POST" : "GET",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${access}` },
      body: payload && JSON.stringify(payload)
    }), env
  });
  try {
    const inventory = { id: "batch", productId: "MILK-500", available: 1, usableUntil: now + 900 };
    expect((await send("admin/inventory", admin, inventory)).status).toBe(200);
    const details = { pinCode: "411021", productId: "MILK-500", method: "pickup", firstName: "Fixture", lastName: "Customer", email: "buyer@example.com", phone: "9990000000", expectedTotalPaise: 26500 };
    expect((await send("checkout/guest-request", guest, { ...details, pinCode: "411000" })).status).toBe(409);
    expect((await send("checkout/guest-request", guest, { ...details, expectedTotalPaise: 1 })).status).toBe(409);
    expect((await send("checkout/guest-request", guest, { ...details, email: "invalid" })).status).toBe(400);
    expect((await send("checkout/guest-request", guest, { ...details, lastName: "" })).status).toBe(400);
    const request = await (await send("checkout/guest-request", guest, {
      ...details, orderAttribution: { analytics: true, advertising: false, campaign: { utm_source: "Google", gbraid: "Ignored" } }
    })).json();
    const saved = db.prepare("SELECT snapshot FROM checkout_requests WHERE id=?").get(request.requestId);
    expect(JSON.parse(saved.snapshot)).toMatchObject({
      checkoutContact: { name: "Fixture Customer", firstName: details.firstName, lastName: details.lastName, email: details.email, submittedAt: expect.any(Number) },
      campaign: { utm_source: "Google" }
    });
    expect(JSON.parse(saved.snapshot).campaign).not.toHaveProperty("gbraid");
    expect(request).toMatchObject({ state: "pending", method: "pickup", deliveryFeePaise: 0, totalPaise: 26500 });
    expect(request).not.toHaveProperty("phone");
    expect((await (await send("checkout/guest-request", guest, details)).json()).requestId).toBe(request.requestId);
    expect((await send("checkout/guest-status", other, {})).status).toBe(401);
    expect((await send("checkout/create-order", guest, { quoteId: request.requestId })).status).toBe(401);
    const approval = { quoteId: request.requestId, customerId: "buyer", addressId: "address", runId: "run", batches: ["batch"], handoverAt: handover };
    expect((await send("admin/approve-quote", admin, approval)).status).toBe(409);
    expect((await send("admin/inventory", admin, { ...inventory, usableUntil: now + 7200 })).status).toBe(200);
    expect((await send("admin/approve-quote", admin, approval)).status).toBe(200);
    expect((await send("admin/inventory", admin, { ...inventory, available: 0 })).status).toBe(409);
    expect((await (await send("admin/inventory", admin)).json()).batches[0]).toMatchObject({ available: 1, reserved: 1, sellable: 0 });
    expect(await (await send("checkout/guest-status", guest, {})).json()).toMatchObject({ state: "approved", handoverAt: handover });
    expect((await send("checkout/create-order", other, { quoteId: request.requestId })).status).toBe(401);
    const create = () => send("checkout/create-order", guest, { quoteId: request.requestId });
    const response = await create();
    expect(response.status).toBe(201);
    const order = await response.json();
    expect(order.amount).toBe(26500);
    expect(order.checkoutContact).toEqual({ name: "Fixture Customer", email: details.email, contact: "+919990000000" });
    expect((await (await create()).json()).providerOrderId).toBe(order.providerOrderId);
    expect(providerCalls).toHaveLength(1);
    expect(providerCalls[0]).toMatchObject({ amount: 26500, notes: { fulfilment: "pickup" } });
    expect(await (await send("checkout/guest-status", guest, { refreshPayment: true })).json()).toMatchObject({ paymentStatus: "FAILED" });
    const signature = createHmac("sha256", env.RAZORPAY_TEST_KEY_SECRET).update("order_abc|pay_abc").digest("hex");
    const verification = { orderId: order.orderId, razorpay_order_id: "order_abc", razorpay_payment_id: "pay_abc", razorpay_signature: signature };
    expect((await send("checkout/verify", guest, { ...verification, razorpay_order_id: "order_wrong" })).status).toBe(400);
    expect((await send("checkout/verify", guest, { ...verification, razorpay_signature: "0".repeat(64) })).status).toBe(400);
    expect((await send("checkout/verify", guest, { ...verification, razorpay_order_id: undefined })).status).toBe(400);
    expect((await (await send("checkout/guest-status", guest, {})).json()).state).toBe("approved");
    const confirmed = await send("checkout/verify", guest, verification);
    expect(await confirmed.json()).toEqual({ status: "CAPTURED" });
    expect((await (await send("checkout/guest-status", guest, {})).json()).state).toBe("recorded");
    expect((await create()).status).toBe(409);

    const oldAccess = "fixture_previous_guest_waiting_for_manual_approval";
    const newAccess = "fixture_new_guest_pressing_the_payment_button";
    const spareAccess = "fixture_guest_checking_the_last_remaining_pack";
    const previous = await (await send("checkout/guest-request", oldAccess, details)).json();
    expect(previous.state).toBe("pending");
    db.exec("INSERT INTO checkout_stock VALUES ('MILK-500',1), ('MILK-1L',1)");
    env.INSTANT_CHECKOUT_ENABLED = "true";
    const storefrontStock = async () => (await send("checkout/stock", "")).json();
    expect(await storefrontStock()).toEqual({ stock: { "MILK-500": 1, "MILK-1L": 1 } });
    const resumed = await (await send("checkout/guest-status", oldAccess, {})).json();
    expect(resumed).toMatchObject({ state: "approved", instant: true, requestId: previous.requestId });
    expect((await send("checkout/guest-request", newAccess, details)).status).toBe(409);
    expect((await (await send("checkout/guest-status", newAccess, {})).json()).state).toBe("sold_out");
    expect(db.prepare("SELECT available FROM checkout_stock WHERE product_id='MILK-500'").get().available).toBe(0);

    db.prepare("UPDATE quotes SET expires_at=? WHERE id=?").run(now - 1, previous.requestId);
    const [resultA, resultB] = await Promise.all([
      send("checkout/guest-status", newAccess, {}),
      send("checkout/guest-request", spareAccess, details)
    ]);
    const attempts = await Promise.all([resultA.json(), resultB.json()]);
    expect(attempts.filter(attempt => attempt.state === "approved")).toHaveLength(1);
    expect(db.prepare("SELECT COUNT(*) AS total FROM checkout_stock_holds").get().total).toBe(1);

    db.prepare("UPDATE checkout_stock SET available=2 WHERE product_id='MILK-1L'").run();
    const oneLitre = { ...details, pinCode: "", productId: "MILK-1L", quantity: 2, expectedTotalPaise: 80000 };
    const litreAccess = "fixture_immediate_live_checkout_for_a_single_litre";
    const direct = await (await send("checkout/guest-request", litreAccess, oneLitre)).json();
    expect(direct).toMatchObject({ state: "approved", instant: true, totalPaise: 80000, deliveryFeePaise: 0 });
    expect(db.prepare("SELECT available FROM checkout_stock WHERE product_id='MILK-1L'").get().available).toBe(0);
    const directOrder = await send("checkout/create-order", litreAccess, { quoteId: direct.requestId });
    expect(directOrder.status).toBe(201);
    const directIdentity = await directOrder.json();
    expect(await (await send("checkout/guest-options", litreAccess, oneLitre)).json()).toMatchObject({ stockAvailable: false });
    db.prepare("UPDATE quotes SET expires_at=? WHERE id=?").run(now - 360, direct.requestId);
    expect(await recoverExpiredCheckoutStock(binding, razorpayConfig(env))).toMatchObject({ released: 1, errors: 0 });
    expect(await (await send("checkout/guest-options", litreAccess, oneLitre)).json()).toMatchObject({ stockAvailable: true });
    const lateOrder = db.prepare("SELECT * FROM orders WHERE id=?").get(directIdentity.orderId);
    await reconcileOrder(binding, lateOrder, { id: "pay_late", order_id: "order_def", amount: 80000, currency: "INR",
      status: "captured", captured: true, created_at: now });
    expect(db.prepare("SELECT available FROM checkout_stock WHERE product_id='MILK-1L'").get().available).toBe(0);
    expect((await storefrontStock()).stock["MILK-1L"]).toBe(0);
    expect(db.prepare("SELECT fulfilment_status FROM orders WHERE id=?").get(lateOrder.id).fulfilment_status).toBe("CONFIRMED");
    expect(providerCalls[1]).toMatchObject({ amount: 80000, notes: { sku: "MILK-1L", quantity: "2" } });

    const subAccess = "fixture_subscription_session_access_token";
    const sub = { pinCode: "411021", planId: "HHB-500-A14-V1", totalPaise: 343000, cycleCount: 6,
      accepted: true, firstName: "Fixture", lastName: "Customer", phone: "9990000000", address: "Fixture delivery address", house: "Flat 2", mapLocation: "Fixture Building" };
    expect(await (await send("subscription-checkout/options", subAccess, { ...sub, pinCode: "411000" })).json())
      .toEqual({ eligible: false, enabled: false });
    expect(await (await send("subscription-checkout/options", subAccess, { ...sub, verifyPlan: true })).json())
      .toMatchObject({ eligible: true, enabled: true, cycleCount: 6, totalPaise: 343000, deliveryFeePaise: 21000 });
    expect((await send("subscription-checkout/create", subAccess, { ...sub, totalPaise: 1 })).status).toBe(409);
    expect((await send("subscription-checkout/create", subAccess, { ...sub, house: " " })).status).toBe(400);
    const mandate = await (await send("subscription-checkout/create", subAccess, sub)).json();
    expect(mandate).toMatchObject({ providerSubscriptionId: "sub_fixture", keyId: "rzp_test_fixture" });
    expect(await (await send("subscription-checkout/create", subAccess, sub)).json()).toEqual(mandate);
    expect(db.prepare("SELECT contact_name, map_location FROM subscription_checkouts").get()).toMatchObject({ contact_name: "Fixture Customer", map_location: sub.mapLocation });
    expect(mandateCalls).toHaveLength(1);
    expect(mandateCalls[0]).toMatchObject({ total_count: 6, quantity: 1, plan_id: "plan_fixture" });
    expect((await send("subscription-checkout/status", other, {})).status).toBe(401);
    const authorization = { razorpay_payment_id: "pay_subscription", razorpay_subscription_id: "sub_fixture",
      razorpay_signature: createHmac("sha256", "fake-secret").update("pay_subscription|sub_fixture").digest("hex") };
    expect((await send("subscription-checkout/verify", subAccess, { ...authorization, razorpay_subscription_id: "sub_wrong" })).status).toBe(401);
    expect(await (await send("subscription-checkout/verify", subAccess, authorization)).json()).toEqual({ mandateStatus: "active", funded: true });
    expect(await (await send("subscription-checkout/verify", subAccess, authorization)).json()).toEqual({ mandateStatus: "active", funded: true });
    expect(db.prepare("SELECT COUNT(*) AS n FROM scheduled_deliveries").get().n).toBe(14);

    const analytics = { GA4_MEASUREMENT_ID: "G-FIXTURE", GA4_MEASUREMENT_PROTOCOL_SECRET: "fixture" };
    const identity = { clientId: "123.456", sessionId: 42, advertising: false, personalization: true };
    await storeCheckoutAttribution(binding, analytics, request.requestId, identity);
    const browserPurchase = await claimOrderBrowserPurchase(binding, order.orderId, true);
    expect(browserPurchase).toMatchObject({
      transaction_id: order.orderId, razorpay_order_id: "order_abc", razorpay_payment_id: "pay_abc", value: 265
    });
    expect(await claimOrderBrowserPurchase(binding, order.orderId, true)).toBeUndefined();
    await acknowledgeBrowserPurchase(binding, order.orderId);
    await storeCheckoutAttribution(binding, analytics, direct.requestId, identity);
    await storeCheckoutAttribution(binding, analytics, mandate.subscriptionId, identity);
    expect(await deliverCheckoutConversions(binding, analytics)).toEqual({ configured: true, delivered: 2 });
    expect(await deliverCheckoutConversions(binding, analytics)).toEqual({ configured: true, delivered: 0 });
    expect(await claimOrderBrowserPurchase(binding, lateOrder.id)).toBeUndefined();
    expect(await claimSubscriptionBrowserPurchase(binding, mandate.subscriptionId)).toBeUndefined();
    expect(conversionCalls.map(call => call.events[0].params)).toEqual(expect.arrayContaining([
      expect.objectContaining({ transaction_id: lateOrder.id, currency: "INR", value: 800, shipping: 0,
        razorpay_order_id: "order_def", razorpay_payment_id: "pay_late", session_id: 42 }),
      expect.objectContaining({ transaction_id: `sub-${mandate.subscriptionId}`, currency: "INR", value: 3220, shipping: 210, form_type: "subscription",
        razorpay_subscription_id: "sub_fixture", razorpay_payment_id: "pay_subscription", session_id: 42 })
    ]));
    expect(conversionCalls.every(call => call.consent.ad_personalization === "DENIED")).toBeTruthy();
    expect(JSON.stringify(conversionCalls)).not.toMatch(/411021|9990000000|Fixture delivery address/);

    db.exec("DELETE FROM commerce_rate_limits; UPDATE checkout_stock SET available=1 WHERE product_id='MILK-1L'");
    const couponAccess = "fixture_coupon_razorpay_checkout_access";
    env.CHECKOUT_TEST_COUPON_HASH = createHash("sha256").update("TESTDISCOUNT").digest("hex");
    const couponOrder = { ...oneLitre, quantity: 1, couponCode: "testdiscount" };
    expect(await (await send("checkout/guest-options", couponAccess, couponOrder)).json())
      .toMatchObject({ subtotalPaise: 400, discountPaise: 39600, deliveryFeePaise: 0 });
    expect((await send("checkout/guest-options", couponAccess, { ...couponOrder, couponCode: "invalid" })).status).toBe(400);
    expect((await send("checkout/guest-request", couponAccess, { ...couponOrder, expectedTotalPaise: 100 })).status).toBe(409);
    const discounted = await (await send("checkout/guest-request", couponAccess, { ...couponOrder, expectedTotalPaise: 400 })).json();
    expect(discounted).toMatchObject({ state: "approved", totalPaise: 400 });
    const discountedPayment = await send("checkout/create-order", couponAccess, { quoteId: discounted.requestId });
    expect(discountedPayment.status).toBe(201);
    expect(await discountedPayment.json()).toMatchObject({ providerOrderId: "order_coupon", amount: 400 });
    expect(providerCalls[2]).toMatchObject({ amount: 400, currency: "INR" });

    db.exec("DELETE FROM commerce_rate_limits; UPDATE checkout_stock SET available=1 WHERE product_id='MILK-1L'");
    const deliveryCouponAccess = "fixture_delivery_coupon_checkout_access";
    const deliveryCouponOrder = { ...couponOrder, pinCode: "411021", method: "delivery", house: "Flat 12", address: "Fixture Road, Pune" };
    const discountedDelivery = { subtotalPaise: 400, deliveryFeePaise: 108, discountPaise: 39600, deliveryDiscountPaise: 10692 };
    expect(await (await send("checkout/guest-options", deliveryCouponAccess, deliveryCouponOrder)).json())
      .toMatchObject(discountedDelivery);
    expect((await send("checkout/guest-request", deliveryCouponAccess, { ...deliveryCouponOrder, expectedTotalPaise: 11200 })).status).toBe(409);
    const deliveryRequest = await (await send("checkout/guest-request", deliveryCouponAccess, { ...deliveryCouponOrder, expectedTotalPaise: 508 })).json();
    expect(deliveryRequest).toMatchObject({ ...discountedDelivery, state: "approved", totalPaise: 508, coupon: "TESTDISCOUNT" });
    const deliveryPayment = await send("checkout/create-order", deliveryCouponAccess, { quoteId: deliveryRequest.requestId });
    expect(deliveryPayment.status).toBe(201);
    expect(await deliveryPayment.json()).toMatchObject({ providerOrderId: "order_deliveryCoupon", amount: 508 });
    expect(providerCalls[3]).toMatchObject({ amount: 508, currency: "INR" });
    const paidDelivery = db.prepare("SELECT * FROM orders WHERE provider_order_id='order_deliveryCoupon'").get();
    await reconcileOrder(binding, paidDelivery, {
      id: "pay_deliveryCoupon", order_id: "order_deliveryCoupon", amount: 508, currency: "INR",
      status: "captured", captured: true, created_at: now, method: "upi"
    });
    expect(await claimOrderBrowserPurchase(binding, paidDelivery.id, true)).toMatchObject({
      transaction_id: paidDelivery.id, value: 4, amount_paid: 5.08, shipping: 1.08,
      coupon: "TESTDISCOUNT", shipping_tier: "delivery", payment_type: "upi",
      razorpay_order_id: "order_deliveryCoupon", razorpay_payment_id: "pay_deliveryCoupon",
      items: [{ item_id: "MILK-1L", item_name: "Fresh Goat Milk", price: 4, quantity: 1 }]
    });

  } finally {
    globalThis.fetch = nativeFetch;
    db.close();
  }
});

test("temporary delivery lookup errors can be retried without a WhatsApp handoff", async ({ page }) => {
  let attempts = 0;
  await page.route("**/api/checkout/guest-options", route => {
    attempts++;
    return route.fulfill(attempts === 1 ? { status: 503, json: {} } : { json: { enabled: true, stockAvailable: true, deliveryAvailable: true, subtotalPaise: 26500, deliveryFeePaise: 12000 } });
  });
  await page.goto("/try-fresh-goat-milk-in-pune");
  await page.getByLabel("Delivery PIN code").fill("411016");
  const form = page.locator("#trial-form");
  const retry = form.getByRole("button", { name: "Retry delivery check" });
  await expect(retry).toBeVisible();
  await expect(form).not.toContainText("Delivery Available");
  await expect(form.getByRole("button", { name: "Ask on WhatsApp" })).toBeHidden();
  await retry.click();
  await expect(form.getByRole("button", { name: "Continue to checkout" })).toBeVisible();
  await expect(form).toContainText("Delivery Available");
});

test("Maps quota exhaustion keeps the typed address and Baner collection available", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.addInitScript(() => localStorage.setItem("hhb_consent_v2", '{"analytics":false,"advertising":false,"personalization":false}'));
  await page.route(/google(tagmanager|analytics)\.com/, route => route.abort());
  await page.route("**/api/delivery-estimate?pin=411016", route => route.fulfill({ json: { feePaise: 12000 } }));
  await page.route("**/api/checkout/guest-options", route => route.fulfill({
    json: { enabled: true, instant: true, subtotalPaise: 26500, deliveryFeePaise: 12000 }
  }));
  let addressLoads = 0;
  await page.route("**/api/address-search", route => {
    addressLoads++;
    return route.fulfill({ json: { key: "fixture" } });
  });
  await page.route("https://maps.googleapis.com/maps/api/js?*", route => route.fulfill({
    contentType: "application/javascript",
    body: `window.google = { maps: { importLibrary: async () => ({
      AutocompleteSessionToken: class {},
      AutocompleteSuggestion: { fetchAutocompleteSuggestions: async () => {
        window.addressRequests = (window.addressRequests || 0) + 1;
        throw Object.assign(new Error("Daily quota exceeded"), { code: 8 });
      } }
    }) } }; window.hhbMapsReady();`
  }));
  await page.goto("/try-fresh-goat-milk-in-pune");
  await page.getByLabel("Delivery PIN code").fill("411016");
  await page.getByRole("button", { name: "Continue to checkout" }).click();
  const checkout = page.locator("#trial-online-payment");
  await expect(checkout.getByRole("radio", { name: /pick it up.*Baner, Pune/i })).toBeVisible();
  await expect(checkout.getByRole("radio", { name: /book your own Porter.*Baner, Pune/i })).toBeVisible();
  const search = checkout.getByRole("combobox", { name: "Search delivery address" });
  expect(addressLoads).toBe(0);
  const manual = checkout.getByRole("button", { name: "Use typed address" });
  await search.fill("Test Road");
  await expect(manual).toBeVisible();
  await search.fill("Test Road, Baner, Pune");
  await expect(manual).toBeVisible();
  expect(await page.evaluate(() => window.addressRequests)).toBe(1);
  await manual.click();
  const address = checkout.getByLabel("Delivery address", { exact: true });
  await expect(address).toHaveValue("Test Road, Baner, Pune");
  await expect(search).toHaveValue("");
  await expect(address).toBeFocused();
  await expect(checkout.locator("[data-active-total]")).toHaveText("₹385");
});

test("delivery repricing failure keeps pickup and Porter usable and allows retry", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 700 });
  await page.route(/google(tagmanager|analytics)\.com/, route => route.abort());
  await page.route("**/api/delivery-estimate?pin=411008", route => route.fulfill({ json: { feePaise: 4800 } }));
  await page.route("**/api/address-search", route => route.fulfill({ json: { key: "fixture" } }));
  await page.route("https://maps.googleapis.com/maps/api/js?*", route => route.fulfill({
    contentType: "application/javascript",
    body: googleAddressFixture("", "411016")
  }));
  let reprices = 0;
  await page.route("**/api/checkout/guest-options", route => {
    const changed = route.request().postDataJSON().pinCode === "411016";
    if (changed && ++reprices === 1) return route.fulfill({ status: 503, json: { error: "Temporarily unavailable" } });
    return route.fulfill({ json: { enabled: true, instant: true, subtotalPaise: 26500, deliveryFeePaise: changed ? 12000 : 4800 } });
  });
  await page.goto("/try-fresh-goat-milk-in-pune");
  await page.getByRole("button", { name: "Customise" }).click();
  await page.getByRole("button", { name: "Reject all" }).click();
  await page.getByLabel("Delivery PIN code").fill("411008");
  await page.getByRole("button", { name: "Continue to checkout" }).click();
  const box = page.locator("#trial-online-payment");
  const search = box.getByRole("combobox", { name: "Search delivery address" });
  await search.fill("Pune");
  const suggestions = box.getByRole("listbox");
  await expect(suggestions).toBeVisible();
  await expect(suggestions).toHaveCSS("position", "static");
  await expect(box.getByRole("img", { name: "Google Maps" })).toBeVisible();
  const boxBounds = await box.boundingBox();
  const listBounds = await suggestions.boundingBox();
  expect(listBounds.height).toBeLessThan(180);
  expect(listBounds.width).toBeLessThan(boxBounds.width);
  await suggestions.getByRole("option").click();
  await expect(box.getByText("Couldn’t update delivery fees.", { exact: false })).toBeVisible();
  await expect(box.getByRole("button", { name: "Pay Now" })).toBeHidden();
  await box.getByRole("radio", { name: /pick it up/i }).check();
  await expect(box.locator("[data-active-total]")).toHaveText("₹265");
  await expect(box.getByRole("button", { name: "Pay Now" })).toBeVisible();
  await box.getByRole("radio", { name: /book your own porter/i }).check();
  await expect(box.locator("[data-active-total]")).toHaveText("₹265");
  await box.getByRole("radio", { name: /deliver to me/i }).check();
  await box.getByRole("button", { name: "Retry delivery quote" }).click();
  await expect(box.locator("[data-active-total]")).toHaveText("₹385");
  await expect(box.getByRole("button", { name: "Pay Now" })).toBeVisible();
  expect(await box.locator("#trial-active-totals").evaluate(el => el.compareDocumentPosition(document.querySelector("#trial-checkout-phone")) & Node.DOCUMENT_POSITION_FOLLOWING)).toBeTruthy();
});

test("checkout applies the coupon to delivery only while delivery is selected", async ({ page }) => {
  await page.addInitScript(() => { localStorage.setItem("hhb_consent_v2", '{"analytics":true,"advertising":false,"personalization":false}'); });
  await page.addInitScript(() => {
    window.Razorpay = class {
      constructor(options) { this.options = options; }
      on() {}
      open() { this.options.modal.ondismiss(); }
    };
  });
  await page.route(/google(tagmanager|analytics)\.com/, route => route.abort());
  await page.route("**/api/checkout/guest-request", route => {
    expect(route.request().postDataJSON()).toMatchObject({ couponCode: "TESTDISCOUNT", expectedTotalPaise: 373, method: "delivery" });
    return route.fulfill({ json: { requestId: "coupon-fixture", state: "approved", paymentStatus: "UNPAID", method: "delivery",
      totalPaise: 373, subtotalPaise: 265, deliveryFeePaise: 108, coupon: "TESTDISCOUNT", productId: "MILK-500", quantity: 1 } });
  });
  await page.route("**/api/checkout/create-order", route => route.fulfill({ json: {
    orderId: "coupon-fixture", providerOrderId: "order_couponfixture", keyId: "rzp_test_fixture", amount: 373, currency: "INR"
  } }));
  await page.route("**/api/delivery-estimate?pin=411008", route => route.fulfill({ json: { feePaise: 10800 } }));
  await page.route("**/api/checkout/guest-options", route => route.fulfill({ json: {
    enabled: true, instant: true, deliveryAvailable: true,
    ...(route.request().postDataJSON().couponCode
      ? { subtotalPaise: 265, deliveryFeePaise: 108, discountPaise: 26235, deliveryDiscountPaise: 10692 }
      : { subtotalPaise: 26500, deliveryFeePaise: 10800 })
  } }));
  await page.goto("/try-fresh-goat-milk-in-pune");
  await page.getByLabel("Delivery PIN code").fill("411008");
  const readCartEvents = () => page.evaluate(() =>
    window.dataLayer.flatMap((message, index) => ["add_to_cart", "begin_checkout"].includes(message.event)
      ? [{ message, reset: window.dataLayer[index - 1] }] : []));
  await expect.poll(readCartEvents).toEqual([]);
  await page.getByRole("button", { name: "Continue to checkout" }).click();
  const addToCart = {
    reset: { ecommerce: null },
    message: { event: "add_to_cart", ecommerce: { value: 265, currency: "INR",
      items: [{ item_id: "MILK-500", item_name: "Fresh Goat Milk", item_variant: "500 ml", price: 265, quantity: 1 }]
    } }
  };
  await expect.poll(readCartEvents).toMatchObject([addToCart]);
  expect((await readCartEvents())[0].message.ecommerce).not.toHaveProperty("coupon");
  const checkout = page.locator("#trial-online-payment");
  const total = checkout.locator("[data-active-total]");
  const savings = checkout.locator("#trial-active-totals [data-coupon-saving]");
  await checkout.getByLabel("Coupon code").fill("TESTDISCOUNT");
  await checkout.getByRole("button", { name: "Apply coupon" }).click();
  await expect(total).toHaveText("₹3.73");
  await expect(checkout.locator("[data-active-delivery]")).toHaveText("₹108");
  await expect(savings).toHaveText("−₹369.27");
  await checkout.getByRole("radio", { name: /pick it up/i }).check();
  await expect(total).toHaveText("₹2.65");
  await expect(savings).toHaveText("−₹262.35");
  await checkout.getByRole("radio", { name: /deliver to me/i }).check();
  await expect(total).toHaveText("₹3.73");
  await checkout.getByRole("button", { name: "Remove coupon" }).click();
  await expect(total).toHaveText("₹373");
  await expect(savings).toBeHidden();
  expect(await readCartEvents()).toMatchObject([addToCart]);
  const expected = {
    value: 3.73, currency: "INR", coupon: "TESTDISCOUNT", shipping: 1.08, shipping_tier: "delivery",
    items: [{ item_id: "MILK-500", item_name: "Fresh Goat Milk", item_variant: "500 ml", price: 2.65, quantity: 1 }]
  };
  await checkout.getByLabel("Coupon code").fill("TESTDISCOUNT");
  await checkout.getByRole("button", { name: "Apply coupon" }).click();
  await expect(total).toHaveText("₹3.73");
  for (const [field, value] of Object.entries({
    "First name": "Test", "Last name": "Buyer", "Email address": "buyer@example.com", "Mobile number": "9990000000",
    "Delivery address": "Fixture Street, Pune", "House name or house/flat number": "Flat 12"
  })) await checkout.getByLabel(field, { exact: true }).fill(value);
  await checkout.getByRole("button", { name: "Pay Now" }).click();
  await expect.poll(readCartEvents).toMatchObject([
    addToCart,
    { reset: { ecommerce: null }, message: { event: "begin_checkout", ecommerce: expected } }
  ]);
  await expect(checkout.getByRole("status").last()).toContainText("Payment window closed");
  await checkout.getByRole("button", { name: "Pay Now" }).click();
  await expect(checkout.getByRole("status").last()).toContainText("Payment window closed");
  const cartEvents = await readCartEvents();
  expect(cartEvents).toHaveLength(2);
  for (const { message } of cartEvents) {
    expect(message).not.toHaveProperty("value");
    expect(message).not.toHaveProperty("coupon");
  }
});

test("public milk checkout quotes delivery on the second step and hands off only to WhatsApp", async ({ page }) => {
  await page.addInitScript(() => { localStorage.setItem("hhb_consent_v2", '{"analytics":true,"advertising":false,"personalization":false}'); });
  await page.route(/google(tagmanager|analytics)\.com/, route => route.abort());
  const quotePins = [];
  await page.route("**/api/delivery-estimate?pin=*", route => {
    const pin = new URL(route.request().url()).searchParams.get("pin");
    quotePins.push(pin);
    return route.fulfill({ json: { feePaise: pin === "411016" ? 12000 : null } });
  });
  const paymentRequests = [];
  await page.route(/razorpay\.com|\/api\/(checkout|subscription-checkout)\//, route => {
    paymentRequests.push(route.request().url());
    return route.abort();
  });
  await page.goto("/fresh-goat-milk");
  await expect(page).toHaveURL(/\/fresh-goat-milk$/);
  await expect(page.locator("meta[name=robots]")).toHaveAttribute("content", "index, follow");
  const select = page.locator("#trial-form");
  await select.getByRole("radio", { name: "1 litre" }).check();
  await select.getByLabel("Delivery PIN code").fill("411016");
  expect(quotePins).toEqual([]);
  await select.getByRole("button", { name: "Continue to checkout" }).click();
  const checkout = page.locator("#fresh-milk-checkout");
  await expect(checkout.getByRole("heading", { name: "Checkout" })).toBeFocused();
  await expect(checkout.locator("[data-checkout-total]")).toHaveText("₹520");
  await checkout.getByLabel("Delivery PIN code").fill("411555");
  await expect(checkout.locator("[data-checkout-fee]")).toHaveText("To confirm on WhatsApp");
  await expect(checkout.locator("[data-checkout-total-row]")).toBeHidden();
  await checkout.getByLabel("Delivery PIN code").fill("411016");
  await expect(checkout.locator("[data-checkout-total]")).toHaveText("₹520");
  await checkout.getByRole("radio", { name: /Book your own Porter/ }).check();
  await expect(checkout.getByLabel("Delivery PIN code")).toBeHidden();
  await expect(checkout.locator("[data-checkout-total]")).toHaveText("₹400");
  await checkout.getByRole("radio", { name: /Deliver to me/ }).check();
  await expect(checkout.locator("[data-checkout-total]")).toHaveText("₹520");
  await page.route("https://wa.me/**", route => route.fulfill({ status: 204 }));
  const [handoff] = await Promise.all([
    page.waitForRequest(request => request.url().startsWith("https://wa.me/")),
    checkout.getByRole("button", { name: "Continue on WhatsApp" }).click()
  ]);
  const message = new URL(handoff.url()).searchParams.get("text");
  expect(message).toContain("*New website order request*\n\n*Product:* Fresh goat milk");
  expect(message).toMatch(/\*Reference:\* HHB-[A-F0-9]{11}/);
  expect(message).toContain("*Fulfilment:* Home delivery\n*Delivery PIN:* 411016");
  expect(message).toContain("*Milk subtotal:* ₹400\n*Delivery fee:* ₹120 estimated\n*Estimated total:* ₹520");
  await checkout.getByRole("radio", { name: /Book your own Porter/ }).check();
  const [porterHandoff] = await Promise.all([
    page.waitForRequest(request => request.url().startsWith("https://wa.me/")),
    checkout.getByRole("button", { name: "Continue on WhatsApp" }).click()
  ]);
  const porter = new URL(porterHandoff.url()).searchParams.get("text");
  expect(porter).toContain("*Fulfilment:* Customer-booked Porter\n*Collection area:* Baner, Pune");
  expect(porter).toContain("*Milk total:* ₹400\n*Porter fee:* Customer pays Porter directly");
  expect(porter).not.toContain("Delivery PIN");
  const events = await page.evaluate(() => (window.hhbGoogleLayer ?? window.dataLayer).map(entry => Array.from(entry)).filter(entry => entry[0] === "event"));
  expect(JSON.stringify(events)).toContain("order_enquiry_handoff");
  expect(JSON.stringify(events)).not.toMatch(/411016|411555|"purchase"/);
  expect(paymentRequests).toEqual([]);
});

test("public milk checkout supports pickup without a PIN and subscription without card details", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("hhb_consent_v2", '{"analytics":false,"advertising":false,"personalization":false}'));
  await page.route("https://wa.me/**", route => route.fulfill({ body: "WhatsApp fixture" }));
  await page.goto("/fresh-goat-milk");
  const select = page.locator("#trial-form");
  const checkout = page.locator("#fresh-milk-checkout");
  await select.getByRole("button", { name: "Continue to checkout" }).click();
  await checkout.getByRole("button", { name: "Continue on WhatsApp" }).click();
  await expect(checkout.getByLabel("Delivery PIN code")).toBeFocused();
  await checkout.getByRole("radio", { name: /Pick it up.*Baner, Pune/ }).check();
  await expect(checkout.locator("[data-checkout-total]")).toHaveText("₹265");
  await checkout.getByRole("button", { name: "Continue on WhatsApp" }).click();
  await expect(page).toHaveURL(/^https:\/\/wa\.me\//);
  const pickup = new URL(page.url()).searchParams.get("text");
  expect(pickup).toContain("*Fulfilment:* Customer pickup\n*Collection area:* Baner, Pune");
  expect(pickup).not.toContain("Delivery PIN");
  await page.goto("/fresh-goat-milk?subscription=1&size=500&frequency=alternate_days");
  await select.getByLabel("Delivery PIN code").fill("411016");
  await select.getByRole("button", { name: "Continue to checkout" }).click();
  await expect(checkout.locator("[data-checkout-selection]")).toHaveText("500 ml per delivery · Alternate days");
  await expect(checkout.locator("[data-checkout-fee]")).toHaveText("₹210");
  await expect(checkout.locator("[data-checkout-total]")).toHaveText("₹3,430");
  await expect(checkout.getByRole("radio", { name: /Pick it up/ })).toBeHidden();
  await checkout.getByRole("button", { name: "Back to packs" }).click();
  await expect(select.getByRole("radio", { name: "Subscription" })).toBeChecked();
  await expect(select.getByLabel("Delivery PIN code")).toHaveValue("411016");
  await select.getByRole("button", { name: "Continue to checkout" }).click();
  await checkout.getByRole("button", { name: "Continue on WhatsApp" }).click();
  await expect(page).toHaveURL(/^https:\/\/wa\.me\//);
  const plan = new URL(page.url()).searchParams.get("text");
  expect(plan).toContain("*Schedule:* Alternate days, 14 deliveries every four weeks");
  expect(plan).toContain("*Four-week total:* ₹3,430 including delivery");
});

test("paneer request carries pack, quantity and fulfilment into WhatsApp", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("hhb_consent_v2", '{"analytics":true,"advertising":false,"personalization":false}'));
  await page.route(/google(tagmanager|analytics)\.com/, route => route.abort());
  await page.route("**/api/delivery-estimate?pin=*", route => route.fulfill({ json: {
    feePaise: new URL(route.request().url()).searchParams.get("pin") === "411016" ? 12000 : null
  } }));
  await page.route("https://wa.me/**", route => route.fulfill({ status: 204 }));
  await page.goto("/goat-milk-paneer");
  const form = page.locator("#paneer-order-form");
  const submit = form.getByRole("button", { name: "Continue on WhatsApp" });
  await form.getByRole("radio", { name: "400 g", exact: true }).check();
  await form.getByLabel("Quantity").fill("2");
  await submit.click();
  await expect(form.getByLabel("Delivery PIN code")).toBeFocused();
  await form.getByLabel("Delivery PIN code").fill("411011");
  await expect(form.getByRole("status")).toHaveText("Delivery fee confirmed on WhatsApp.");
  await expect(submit).toBeEnabled();
  await form.getByLabel("Delivery PIN code").fill("411016");
  await expect(form.getByRole("status")).toContainText("₹120");
  const submitRequest = async () => {
    const [request] = await Promise.all([
      page.waitForRequest(item => item.url().startsWith("https://wa.me/")), submit.click()
    ]);
    return new URL(request.url()).searchParams.get("text");
  };
  const delivery = await submitRequest();
  expect(delivery).toContain("*Product:* Goat milk paneer\n*Preferred pack:* 400 g\n*Quantity:* 2");
  expect(delivery).toContain("*Delivery PIN:* 411016\n*Estimated delivery fee:* ₹120");
  await form.getByLabel("How would you like it?").selectOption("pickup");
  await expect(form.getByLabel("Delivery PIN code")).toBeHidden();
  const pickup = await submitRequest();
  expect(pickup).toContain("*Fulfilment:* Customer pickup\n*Collection area:* Baner, Pune");
  expect(pickup).not.toMatch(/Delivery PIN|delivery fee/);
  await form.getByLabel("How would you like it?").selectOption("courier");
  const porter = await submitRequest();
  expect(porter).toContain("*Fulfilment:* Customer-booked Porter\n*Collection area:* Baner, Pune");
  const events = await page.evaluate(() => (window.hhbGoogleLayer ?? window.dataLayer).map(entry => Array.from(entry)).filter(entry => entry[0] === "event"));
  expect(events).toEqual(expect.arrayContaining([
    ["event", "order_enquiry_handoff", expect.objectContaining({ placement: "paneer_order", product_id: "goat-milk-paneer", quantity: 2 })]
  ]));
  expect(JSON.stringify(events)).not.toMatch(/411016|411011|"purchase"/);
});
