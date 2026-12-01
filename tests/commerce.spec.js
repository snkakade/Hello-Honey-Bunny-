import { test, expect } from "@playwright/test";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { calculateQuote, parsePricing, toPaise } from "../src/server/commerce/pricing.ts";
import { capturedPayment, razorpayConfig, verifySignature } from "../src/server/commerce/razorpay.ts";
import { cycleDates } from "../src/server/commerce/fulfilment.ts";
import { reconcileOrder } from "../src/server/commerce/reconcile.ts";
import { onRequest } from "../functions/api/[[path]].ts";

const fixture = JSON.parse(readFileSync(new URL("fixtures/commerce-pricing.json", import.meta.url), "utf8"));

test("approved delivery is applied once to an immutable server-priced basket", () => {
  const pricing = parsePricing(fixture.pricing, fixture.approvedDelivery);
  const quote = calculateQuote(pricing, "411021", [
    { productId: "MILK-500", quantity: 1, unitPricePaise: 1 },
    { productId: "MILK-1L", quantity: 1, deliveryFeePaise: 0 }
  ]);
  expect(quote.items.map(item => item.unitPricePaise)).toEqual([26500, 36500]);
  expect(quote).toMatchObject({ subtotalPaise: 63000, deliveryFeePaise: 10800, totalPaise: 73800, requiresConfirmation: true });
  expect(calculateQuote(pricing, "411000", quote.items)).toBeNull();
  expect(calculateQuote(pricing, "41102", quote.items)).toBeNull();
  expect(() => calculateQuote(pricing, "411021", [{ productId: "PANEER-200", quantity: 1 }])).toThrow();
});

test("pricing rejects untrusted rows and validates all four subscription totals", () => {
  const pricing = parsePricing(fixture.pricing, fixture.approvedDelivery);
  expect(pricing.plans.map(plan => plan.amountPaise)).toEqual([686000, 343000, 938000, 469000]);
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
  expect(capturedPayment({ status: "authorized", captured: false, order_id: "order_fixture", amount: 26500, currency: "INR" }, "order_fixture", 26500)).toBe(false);
});

test("paid subscription schedule spans 28 days with exactly 28 or 14 entitlements", () => {
  const daily = cycleDates("2026-12-20", "daily");
  const alternate = cycleDates("2026-12-20", "alternate_days");
  expect(daily.endExclusive).toBe("2027-01-17");
  expect(daily.dates).toHaveLength(28);
  expect(alternate.dates).toHaveLength(14);
  expect(alternate.dates.at(-1)).toBe("2027-01-15");
  expect(() => cycleDates("2027-02-29", "daily")).toThrow();
});

test("pricing outage and disabled or missing commerce bindings fail closed", async () => {
  const request = (path, body) => new Request(`https://hellohoneybunny.com/api/${path}`, body ? {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body)
  } : undefined);
  expect((await onRequest({ request: request("catalog"), env: {} })).status).toBe(503);
  expect((await onRequest({ request: request("delivery/check", { pinCode: "123" }), env: {} })).status).toBe(400);
  expect((await onRequest({ request: request("checkout/create-order", { quoteId: "x" }), env: {} })).status).toBe(503);
});

test("reconciliation stores one captured payment and survives a late failed event", async () => {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(readFileSync(new URL("../migrations/0001_commerce.sql", import.meta.url), "utf8"));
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

test("secure checkout is noindex and has a WhatsApp fallback", async ({ page }) => {
  await page.goto("/checkout");
  await expect(page.locator('meta[name="robots"]')).toHaveAttribute("content", "noindex, follow");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Confirm your goat milk order");
  await expect(page.getByRole("link", { name: "Continue with a WhatsApp enquiry" })).toBeVisible();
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

test("the noindex buying card shows an approved quote and verifies hosted payment", async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem("hhb_consent_v2", '{"analytics":false,"advertising":false,"personalization":false}');
    window.Razorpay = class {
      constructor(options) { this.options = options; }
      on() {}
      open() {
        window.__paymentOpened = { order: this.options.order_id, amount: this.options.amount };
        void this.options.handler({ razorpay_payment_id: "pay_fixture", razorpay_signature: "fixture" });
      }
    };
  });
  await page.route(/google(tagmanager|analytics)\.com/, route => route.abort());
  await page.route("**/api/checkout/readiness", route => route.fulfill({ json: { enabled: true } }));
  await page.route("**/api/delivery-estimate?pin=411021", route => route.fulfill({ json: { feePaise: 10800 } }));
  await page.route("**/api/checkout/quote", route => {
    expect(route.request().postDataJSON()).toEqual({ pinCode: "411021", items: [{ productId: "MILK-500", quantity: 1 }] });
    return route.fulfill({ json: { quoteId: "preview_quote" } });
  });
  let approved = false;
  await page.route("**/api/checkout/quote-status", route => route.fulfill({ json: {
    quoteId: "preview_quote", items: [{ productId: "MILK-500", quantity: 1 }], pinCode: "411021",
    subtotalPaise: 26500, deliveryFeePaise: 10800, totalPaise: 37300,
    state: approved ? "approved" : "pending", paymentStatus: "UNPAID"
  } }));
  await page.route("**/api/checkout/create-order", route => {
    expect(approved).toBe(true);
    expect(route.request().postDataJSON()).toEqual({ quoteId: "preview_quote" });
    return route.fulfill({ json: { orderId: "fixture", providerOrderId: "order_fixture", keyId: "rzp_test_fixture", amount: 37300, currency: "INR" } });
  });
  await page.route("**/api/checkout/verify", route => {
    expect(route.request().postDataJSON()).toMatchObject({ orderId: "fixture", razorpay_payment_id: "pay_fixture" });
    return route.fulfill({ json: { status: "CAPTURED" } });
  });

  await page.goto("/try-fresh-goat-milk-in-pune");
  await expect(page.locator('meta[name="robots"]')).toHaveAttribute("content", "noindex, follow");
  await expect(page.locator("#trial-online-payment")).toBeHidden();
  await page.getByLabel("Delivery PIN code").fill("411021");
  await expect(page.locator("#trial-pack-price")).toHaveText("₹373");
  await page.getByText("Pay online with Razorpay", { exact: true }).click();
  await page.getByLabel("Access code from our team").fill("fixture_code_with_at_least_32_chars");
  await page.getByRole("button", { name: "Review online order" }).click();
  await expect(page.locator("[data-payment-delivery]")).toHaveText("₹108");
  await expect(page.locator("[data-payment-total]")).toHaveText("₹373");
  await expect(page.getByRole("button", { name: "Pay with Razorpay" })).toBeHidden();
  await expect(page.getByRole("link", { name: "Confirm quote on WhatsApp" })).toBeVisible();
  approved = true;
  await page.getByRole("button", { name: "Check confirmation" }).click();
  await page.getByRole("button", { name: "Pay with Razorpay" }).click();
  await expect(page.locator("#trial-payment-status")).toHaveText("Payment verified. Your order is confirmed.");
  expect(await page.evaluate(() => window.__paymentOpened)).toEqual({ order: "order_fixture", amount: 37300 });
  await page.getByRole("radio", { name: "Subscription" }).check();
  await expect(page.locator("#trial-online-payment")).toBeHidden();
  await page.getByRole("radio", { name: /1 litre/ }).check();
  await expect(page.locator("#trial-online-payment")).toBeVisible();
  await expect(page.getByLabel("Quote reference")).toHaveValue("");
});

test("noindex buying retains WhatsApp when Razorpay or delivery data is unavailable", async ({ page }) => {
  await page.route(/google(tagmanager|analytics)\.com/, route => route.abort());
  await page.route("**/api/checkout/readiness", route => route.fulfill({ json: { enabled: false } }));
  await page.route("**/api/delivery-estimate?pin=411021", route => route.fulfill({ status: 503, json: { feePaise: null } }));
  await page.goto("/try-fresh-goat-milk-in-pune");
  await page.getByLabel("Delivery PIN code").fill("411021");
  await expect(page.getByRole("button", { name: "Continue on WhatsApp" })).toBeVisible();
  await expect(page.locator("#trial-online-payment")).toBeHidden();
  await expect(page.locator("#trial-pack-price")).toHaveText("₹265");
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
