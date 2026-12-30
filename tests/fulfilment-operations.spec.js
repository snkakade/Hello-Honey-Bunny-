import { expect, test } from "@playwright/test";
import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { createHmac } from "node:crypto";
import { onRequest } from "../functions/api/[[path]].ts";
import { syncJob } from "../src/server/commerce/store.ts";
import { checkRazorpayRefund } from "../src/server/commerce/reconcile.ts";
import { workbookBridge } from "../src/server/commerce/workbook-bridge.ts";
import { applyDispatchAction, dispatchMessage, dispatchOrder, orderStatusToken, publicOrder, tokenOrder } from "../src/server/commerce/dispatch.ts";

function database() {
  const sqlite = new DatabaseSync(":memory:");
  const migrations = new URL("../migrations/", import.meta.url);
  for (const name of readdirSync(migrations).filter(name => name.endsWith(".sql")).sort()) {
    sqlite.exec(readFileSync(new URL(name,migrations),"utf8"));
  }
  const db = {
    prepare(sql) {
      const prepared=sqlite.prepare(sql);
      let args=[];
      return {
        bind(...values) { args=values; return this; },
        async first() { return prepared.get(...args) ?? null; },
        async all() { return { results:prepared.all(...args) }; },
        async run() { return { meta:prepared.run(...args) }; }
      };
    },
    async batch(steps) {
      sqlite.exec("BEGIN");
      try {
        for (const step of steps) await step.run();
        sqlite.exec("COMMIT");
      } catch (error) {
        sqlite.exec("ROLLBACK");
        throw error;
      }
    }
  };
  const insert = (sql,...args)=>sqlite.prepare(sql).run(...args);
  return { sqlite,db,insert };
}

function checkout({insert},method="pickup") {
  insert("INSERT INTO customers(id,verified_contact) VALUES ('customer','fixture')");
  insert("INSERT INTO pricing_versions VALUES ('pricing','{}',1)");
  insert(`INSERT INTO quotes(id,customer_id,pin,pricing_version,items,subtotal_paise,delivery_paise,total_paise,expires_at)
    VALUES ('request-fixture','customer','411008','pricing','[]',26500,4800,31300,2000000000)`);
  insert(`INSERT INTO checkout_requests(id,access_hash,pin,product_id,method,phone,address,snapshot,expires_at,quote_id,service_date)
    VALUES ('request-fixture','hash','411008','MILK-500',?,'+910000000000',?,'{}',2000000000,'request-fixture','2026-12-05')`,
    method,method==="delivery"?"Flat 1, Fixture address":null);
  insert(`INSERT INTO orders(id,quote_id,customer_id,total_paise,payment_status,fulfilment_status)
    VALUES ('order-fixture','request-fixture','customer',?,'PROCESSING','AWAITING_PAYMENT')`,method==="delivery"?31300:26500);
  insert("UPDATE checkout_requests SET handover_at=2000000000 WHERE id='request-fixture'");
  insert("INSERT INTO order_items VALUES ('order-fixture','MILK-500',1,26500)");
  insert("INSERT INTO checkout_messaging_consent(request_id) VALUES ('request-fixture')");
  insert("UPDATE orders SET payment_status='CAPTURED',fulfilment_status='CONFIRMED' WHERE id='order-fixture'");
}

test("one paid order creates one task and only its owner can release paid pickup details",async()=>{
  const fixture=database();
  const {sqlite,db,insert}=fixture;
  checkout(fixture);
  insert("UPDATE orders SET payment_status='CAPTURED' WHERE id='order-fixture'");
  expect(sqlite.prepare("SELECT COUNT(*) AS count FROM operations_alerts").get().count).toBe(1);
  expect(sqlite.prepare("SELECT COUNT(*) AS count FROM customer_order_messages").get().count).toBe(1);
  const env={ORDER_STATUS_SECRET:"sandbox-only-long-key-for-tests-001",PICKUP_MAP_URL:"https://maps.app.goo.gl/testFixture"};
  const token=await orderStatusToken(env,"order-fixture");
  const order=await tokenOrder(db,env,token);
  expect(publicOrder(order,env).pickupMap).toBeUndefined();
  expect(await tokenOrder(db,env,token.replace("order-fixture","other-fixture"))).toBeNull();
  expect(await applyDispatchAction(db,"request-fixture","CLAIM","SK","")).toBe("Applied");
  expect(await applyDispatchAction(db,"request-fixture","CLAIM","OP","")).toContain("another");
  expect(await applyDispatchAction(db,"request-fixture","PACKED","OP","")).toContain("Take this order");
  expect(await applyDispatchAction(db,"request-fixture","PACKED","SK","")).toBe("Applied");
  expect(await applyDispatchAction(db,"request-fixture","READY","SK","")).toBe("Applied");
  expect(publicOrder(await tokenOrder(db,env,token),env).pickupMap).toBe(env.PICKUP_MAP_URL);
  const readyMessage = dispatchMessage(await dispatchOrder(db, "request-fixture"), env).body;
  expect(readyMessage).toContain("Your milk is ready for pickup.");
  expect(readyMessage).toContain("Pickup location: Kakade’s");
  expect(readyMessage).toContain(env.PICKUP_MAP_URL);
  expect(readyMessage).not.toMatch(/order-status|order-fixture|request-fixture|verified|₹/);
  insert("UPDATE orders SET payment_status='REFUNDED' WHERE id='order-fixture'");
  const refunded=publicOrder(await tokenOrder(db,env,token),env);
  expect(refunded.fulfilment).toBe("CANCELLED");
  expect(refunded.pickupMap).toBeUndefined();
  sqlite.close();
});

test("a delivery credit and manual stock allocation both survive repeated operations",async()=>{
  const fixture=database();
  const {sqlite,db,insert}=fixture;
  checkout(fixture,"delivery");
  for (const action of ["CLAIM","PACKED","DISPATCHED","DELIVERED","RETURN_BOTTLES"]) {
    expect(await applyDispatchAction(db,"order-fixture",action,"SK",action==="RETURN_BOTTLES"?"1":"",action)).toBe("Applied");
  }
  await applyDispatchAction(db,"order-fixture","RETURN_BOTTLES","SK","1","second-credit");
  expect(sqlite.prepare("SELECT amount_paise FROM bottle_credits").all()).toEqual([{amount_paise:4800}]);
  insert("INSERT INTO checkout_stock(product_id,available) VALUES ('MILK-500',2)");
  for (let i=0;i<2;i++) insert(`INSERT OR IGNORE INTO manual_milk_allocations(reference,channel,product_id,quantity,owner)
    VALUES ('HHB-FIXTURE','WhatsApp','MILK-500',1,'SK')`);
  expect(sqlite.prepare("SELECT available FROM checkout_stock").get().available).toBe(1);
  sqlite.close();
});

test("a missed handover can be rescheduled with its original payment after customer contact", async () => {
  const fixture = database();
  const { sqlite, db } = fixture;
  checkout(fixture, "delivery");
  fixture.insert("INSERT INTO payments(id,order_id,amount_paise,captured_at) VALUES ('pay_fixture','order-fixture',31300,1)");
  const apply = (action, note = "") => applyDispatchAction(db, "request-fixture", action, "SK", note);
  try {
    for (const action of ["CLAIM", "CUSTOMER_NOTIFIED", "PACKED", "DISPATCHED"]) {
      expect(await apply(action)).toBe("Applied");
    }
    const schedule = new Date(Date.now() + 86400000 + 19800000).toISOString().slice(0, 16).replace("T", " ");
    expect(await apply("FAILED", "Customer unavailable")).toBe("Applied");
    expect(await apply("RETRY_HANDOVER", schedule)).not.toBe("Applied");
    expect(await apply("CUSTOMER_NOTIFIED")).toBe("Applied");
    expect(await apply("RETRY_HANDOVER", schedule)).toBe("Applied");
    expect(await dispatchOrder(db, "request-fixture")).toMatchObject({
      fulfilment_status: "CONFIRMED", stage: "PACKED", payment_status: "CAPTURED",
      service_date: schedule.slice(0, 10), customer_notified_at: null
    });
    expect(sqlite.prepare("SELECT state FROM fulfilment_exceptions").get().state).toBe("RESOLVED");
    expect(sqlite.prepare("SELECT count(*) AS count FROM payments").get().count).toBe(1);
    expect(await apply("DISPATCHED")).toBe("Applied");
    expect(await apply("FAILED", "Customer unavailable")).toBe("Applied");
    expect(sqlite.prepare("SELECT state FROM fulfilment_exceptions").get().state).toBe("OPEN");
  } finally {
    sqlite.close();
  }
});

test("a contacted failed order can enter refund review and stop fulfilment", async () => {
  const fixture = database();
  const { sqlite, db, insert } = fixture;
  checkout(fixture, "delivery");
  insert("UPDATE orders SET provider_order_id='order_fixture' WHERE id='order-fixture'");
  const apply = (action, note = "", actor = "SK") => applyDispatchAction(db, "request-fixture", action, actor, note);
  for (const action of ["CLAIM", "PACKED", "DISPATCHED", "FAILED"]) {
    expect(await apply(action, action === "FAILED" ? "Customer unavailable" : "")).toBe("Applied");
  }
  const exception = sqlite.prepare("SELECT kind,state FROM fulfilment_exceptions");
  expect(exception.get()).toEqual({ kind: "Failed handover", state: "OPEN" });
  expect(await apply("CANCEL_FULFILMENT")).not.toBe("Applied");
  expect(await apply("CUSTOMER_NOTIFIED")).toBe("Applied");
  expect(await apply("REFUND_REVIEW", "", "MW")).not.toBe("Applied");
  expect(await apply("REFUND_REVIEW")).toBe("Applied");
  expect(await apply("REFUND_REVIEW")).toBe("Applied");
  expect(exception.get()).toEqual({ kind: "Refund review", state: "OPEN" });
  expect(sqlite.prepare("SELECT kind FROM dispatch_actions WHERE kind='REFUND_REVIEW'").all()).toHaveLength(1);
  expect(await apply("CANCEL_FULFILMENT")).toBe("Applied");
  const order = await dispatchOrder(db, "request-fixture");
  expect(order).toMatchObject({ fulfilment_status: "CANCELLED", stage: "STOPPED", payment_status: "CAPTURED", refund_review_open: 1 });
  const fetchBefore = globalThis.fetch;
  let refundStatus = "pending";
  globalThis.fetch = async (url, init) => {
    expect(init.method).toBe("GET");
    if (new URL(url).pathname.endsWith("/refunds")) {
      return Response.json({ items: [{ id: "rfnd_fixture", payment_id: "pay_fixture", currency: "INR", amount: 31300, status: refundStatus }] });
    }
    return Response.json({
      id: "pay_fixture", order_id: "order_fixture", currency: "INR", amount: 31300, amount_refunded: 31300,
      status: "refunded", captured: true, created_at: 1796460000
    });
  };
  try {
    const config = { mode: "test", keyId: "rzp_test_fixture", secret: "fixture" };
    expect(await checkRazorpayRefund(db, config, order, "pay_fixture")).toBe("pending");
    expect((await dispatchOrder(db, "request-fixture")).payment_status).toBe("CAPTURED");
    expect(exception.get()).toEqual({ kind: "Refund review", state: "OPEN" });
    refundStatus = "processed";
    expect(await checkRazorpayRefund(db, config, order, "pay_fixture")).toBe("refunded");
    expect((await dispatchOrder(db, "request-fixture")).payment_status).toBe("REFUNDED");
    expect(exception.get()).toEqual({ kind: "Refund review", state: "RESOLVED" });
    expect(sqlite.prepare("SELECT status FROM refunds WHERE id='rfnd_fixture'").get()).toEqual({ status: "processed" });
  } finally {
    globalThis.fetch = fetchBefore;
    sqlite.close();
  }
});

test("staff and customer pages stay readable across checkout viewport sizes",async({page})=>{
  for (const width of [320,768,1024,1440]) {
    await page.setViewportSize({width,height:900});
    for (const path of ["/order-status","/staff-dispatch"]) {
      await page.goto(path);
      await expect(page.getByRole("main").getByRole("heading",{level:1})).toBeVisible();
      expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
      await expect(page.locator('meta[name="robots"]')).toHaveAttribute("content",/noindex/);
    }
  }
  const key = "0123456";
  let signedIn = false;
  await page.route("**/api/admin/dispatch", route => {
    const payload = route.request().postDataJSON();
    if (payload.action === "SESSION") return route.fulfill(signedIn ? { json: { actor: "MW" } } : { status: 401, json: {} });
    if (payload.action === "UNLOCK") {
      expect(route.request().headers().authorization).toBe(`Bearer ${key}`);
      expect(payload.actor).toBe("MW");
      signedIn = true;
      return route.fulfill({ json: { actor: "MW" } });
    }
    expect(route.request().headers().authorization).toBeUndefined();
    if (payload.action === "LOCK") {
      signedIn = false;
      return route.fulfill({ json: { actor: null } });
    }
    if (payload.action === "QUEUE") return route.fulfill({ json: { orders: [{
      reference: "request-fixture", method: "pickup", stage: "WAITING", owner: "MW"
    }], exceptions: [] } });
    if (payload.action) expect(payload).toEqual({ reference: "request-fixture", action: "SCHEDULE", note: "2030-01-02 15:30" });
    else expect(payload).toEqual({ reference: "request-fixture" });
    return route.fulfill({ json: { details: { reference: "request-fixture", payment: "CAPTURED", stage: "WAITING", method: "pickup" }, owner: "MW",
      payment: { id: "pay_fixture", amount_paise: 26500, captured_at: 1893588000, method: "upi" },
      orderItems: [{ productId: "MILK-500", packMl: 500, quantity: 1 }],
      customerName: "Fixture Buyer", customerEmail: "long-checkout-email-address@delivery.example", address: "Fixture pickup address", recipient: "+91 98765 43210",
      updates: payload.action ? [{ kind: "SCHEDULE", actor: "MW", created_at: 1893588000 }] : [], body: "Order update" } });
  });
  await page.goto("/staff-dispatch#request-fixture");
  await expect(page.getByLabel("Order reference")).toBeHidden();
  await page.getByLabel("Your name").selectOption("MW");
  await page.getByLabel("Staff access key").fill(key);
  await page.getByRole("button", { name: "Unlock order desk" }).click();
  await expect(page.getByRole("button", { name: "Mark as packed", exact: true })).toBeVisible();
  await expect(page.locator("#dispatch-name")).toHaveText("Fixture Buyer");
  await expect(page.locator("#dispatch-order-items")).toHaveText("1 × Fresh goat milk · 500 ml");
  await expect(page.locator("#dispatch-total")).toHaveText("₹265");
  await expect(page.locator("#dispatch-payment-method")).toHaveText("UPI");
  await expect(page.locator("#dispatch-list-items")).toContainText("Customer pickup");
  await expect(page.locator("#dispatch-email")).toHaveText("long-checkout-email-address@delivery.example");
  await expect(page.locator("#dispatch-address")).toHaveText("Fixture pickup address");
  await page.getByText("Customer message", { exact: true }).click();
  await expect(page.getByRole("link", { name: "Open chat in WhatsApp Web" })).toHaveAttribute("href", "https://web.whatsapp.com/send?phone=919876543210&type=phone_number");
  await page.getByText("Customer message", { exact: true }).click();
  for (const width of [320,768,1024,1440]) {
    await page.setViewportSize({width,height:900});
    expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
  }
  await page.getByText("More actions", { exact: true }).click();
  await page.getByRole("button", { name: "Set handover time" }).click();
  await expect(page.getByLabel("Date", { exact: true })).toBeVisible();
  await page.getByLabel("Date", { exact: true }).fill("2030-01-02");
  await page.getByLabel("Time", { exact: true }).fill("15:30");
  await page.getByRole("button", { name: "Save handover time" }).click();
  await expect(page.locator("#dispatch-history li")).toHaveAttribute("data-tone", "schedule");
  await expect(page.locator("#dispatch-history")).toContainText(/Set pickup or delivery time.*MW · .+2030/);
  await page.reload();
  await expect(page.getByRole("button", { name: "Mark as packed", exact: true })).toBeVisible();
  await expect(page.getByLabel("Staff access key")).toBeHidden();
  await page.getByRole("button", { name: "Lock desk" }).click();
  await expect(page.getByLabel("Staff access key")).toBeVisible();
  await expect(page.locator("#dispatch-order")).toBeEmpty();
});

test("mobile staff can filter the queue, claim an order and return to the queue", async ({ page }) => {
  await page.setViewportSize({width:320,height:800});
  let owner;
  const reference = "unassigned-fixture";
  await page.route("**/api/admin/dispatch", route => {
    const { action, reference: id } = route.request().postDataJSON();
    if (action === "SESSION") return route.fulfill({ json: { actor: "SK" } });
    if (action === "QUEUE") return route.fulfill({ json: { orders: [
      { reference, owner, method: "delivery", stage: "WAITING", quantity: 1, productId: "MILK-1L" },
      { reference: "assigned-fixture", owner: "MW", method: "pickup", stage: "PACKED" }
    ], exceptions: [] } });
    expect(id).toBe(reference);
    if (action === "CLAIM") owner = "SK";
    return route.fulfill({ json: {
      owner, details: { reference, payment: "CAPTURED", stage: "WAITING", method: "delivery", fulfilment: "CONFIRMED" },
      orderItems: [{ productId: "MILK-1L", packMl: 1000, quantity: 1 }], body: "Order update"
    } });
  });
  await page.goto("/staff-dispatch");
  await expect(page.locator("#dispatch-list-items li")).toHaveCount(2);
  await expect(page.getByRole("button", { name: "All (2)", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "My orders (0)", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Unassigned (1)", exact: true }).click();
  await expect(page.locator("#dispatch-list-items li")).toHaveCount(1);
  await page.getByRole("button", { name: /1 × 1 litre/ }).click();
  await expect(page.getByRole("heading", { name: "Delivery order" })).toBeFocused();
  await expect(page.getByRole("heading", { name: "Paid orders" })).toBeHidden();
  await expect(page.getByRole("button", { name: "Mark as packed", exact: true })).toBeHidden();
  await page.getByRole("button", { name: "Take this order" }).click();
  await expect(page.getByRole("button", { name: "Mark as packed", exact: true })).toBeFocused();
  await expect(page.locator("#dispatch-owner")).toHaveText("Shrey Kakade");
  await expect(page.getByRole("button", { name: "Mark ready for collection" })).toBeHidden();
  await page.getByRole("button", { name: /All orders/ }).click();
  await page.getByRole("button", { name: "My orders (1)" }).click();
  await expect(page.locator("#dispatch-list-items li")).toHaveCount(1);
  await expect(page.locator("#dispatch-list-items")).toContainText("1 × 1 litre");
});

test("dispatch guides packing, delivery and handover, then freezes the timer", async ({ page }) => {
  await page.clock.install({ time: new Date("2026-12-09T06:00:00Z") });
  const serverNow = Math.floor(Date.now() / 1000);
  let stage = "WAITING";
  let handoverAt;
  let endedAt = null;
  await page.route("**/api/admin/dispatch", route => {
    const { action, note } = route.request().postDataJSON();
    if (action === "SESSION") return route.fulfill({ json: { actor: "SK" } });
    if (action === "QUEUE") {
      const row = { reference: "fixture-delivery", method: "delivery", stage, owner: "SK", customerName: "Shrey", placedAt: serverNow - 3600 };
      return route.fulfill({ json: {
        orders: endedAt ? [] : [row],
        completed: endedAt ? [{ ...row, completedAt: endedAt }] : [],
        exceptions: []
      } });
    }
    if (action === "SCHEDULE") handoverAt = Date.parse(note.replace(" ", "T") + ":00+05:30") / 1000;
    else if (action) stage = action;
    if (stage === "DELIVERED") endedAt ??= serverNow;
    return route.fulfill({ json: {
      details: { reference: "fixture-delivery", payment: "CAPTURED", stage, method: "delivery", handoverAt,
        fulfilment: stage === "DISPATCHED" ? "OUT_FOR_DELIVERY" : stage === "DELIVERED" ? "DELIVERED" : "CONFIRMED" },
      address: "Fixture delivery address", owner: "SK", body: "", orderItems: [{ packMl: 500, quantity: 1 }],
      timing: { serverNow, startedAt: serverNow - 3600, startedFrom: "order", endedAt,
        endStatus: endedAt ? "delivered" : null }
    } });
  });
  await page.goto("/staff-dispatch#fixture-delivery");
  const next = page.locator("#dispatch-form button[type=submit]");
  const elapsed = page.locator("#dispatch-elapsed");
  await expect(page.getByRole("heading", { name: "What to pack" })).toBeVisible();
  await expect(next).toHaveText("Mark as packed");
  await expect(elapsed).toHaveText("01:00:00");
  await page.clock.runFor(2000);
  await expect(elapsed).toHaveText(/01:00:0[2-9]/);
  await next.click();
  await expect(page.getByRole("heading", { name: "Where to deliver" })).toBeVisible();
  await expect(page.locator("#dispatch-destination")).toHaveText("Fixture delivery address");
  await page.getByText("Packed items", { exact: true }).click();
  await expect(page.locator("#dispatch-order-items")).toBeVisible();
  await expect(next).toHaveText("Save handover time");
  await page.getByLabel("Date", { exact: true }).fill("2030-01-02");
  await page.getByLabel("Time", { exact: true }).fill("15:30");
  await next.click();
  await expect(next).toHaveText("Mark out for delivery");
  await next.click();
  await expect(next).toHaveText("Complete handover");
  await next.click();
  await expect(page.locator("#dispatch-timer-label")).toHaveText("Time to handover");
  await page.clock.runFor(5000);
  await expect(elapsed).toHaveText("01:00:00");
  await expect(page.getByRole("button", { name: "All (0)", exact: true })).toBeVisible();
  await expect(page.locator("#dispatch-list-items li")).toHaveCount(0);
  await page.getByRole("button", { name: "Completed (1)", exact: true }).click();
  await expect(page.locator("#dispatch-list-items li")).toHaveCount(1);
  const completedCard = page.getByRole("button", { name: /Shrey Completed/ });
  await expect(completedCard).toContainText(`Ordered ${new Intl.DateTimeFormat("en-IN", {
    dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Kolkata"
  }).format((serverNow - 3600) * 1000)}`);
  await expect(completedCard).not.toContainText("#FIXTURE");
  await completedCard.click();
  await expect(page.locator("#dispatch-timer-label")).toHaveText("Time to handover");
});

test("staff can log a cash pickup as a new unassigned order on mobile", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 780 });
  let reference;
  await page.route("**/api/admin/dispatch", route => {
    const data = route.request().postDataJSON();
    if (data.action === "SESSION") return route.fulfill({ json: { actor: "MW" } });
    if (data.action === "FIND_CUSTOMERS") return route.fulfill({ json: { customers: [{ name: "Fixture Customer", phone: "9876543210", email: "fixture@example.com" }] } });
    if (data.action === "QUEUE") return route.fulfill({ json: {
      orders: reference ? [{ reference, method: "pickup", stage: "WAITING", productId: "MILK-500", quantity: 1 }] : [], exceptions: []
    } });
    expect(data).toMatchObject({ action: "NEW_ORDER", name: "Fixture Customer", phone: "9876543210", paymentMode: "cash",
      productId: "MILK-500", method: "pickup", paid: "240", discount: "25", receivedBy: "MW" });
    expect(data).not.toHaveProperty("address");
    reference = `offline-${data.requestId}`;
    return route.fulfill({ status: 201, json: { reference } });
  });
  await page.goto("/staff-dispatch");
  await page.getByRole("button", { name: "New order" }).click();
  const intake = page.getByRole("dialog");
  await intake.getByLabel("Customer name").fill("Fix");
  const customerName = intake.getByRole("combobox", { name: "Customer name" });
  const match = intake.getByRole("option", { name: /Fixture Customer/ });
  await expect(match).toBeVisible();
  const fieldBox = await customerName.boundingBox();
  const dropdownBox = await intake.getByRole("listbox").boundingBox();
  expect(dropdownBox.y - (fieldBox.y + fieldBox.height)).toBeLessThanOrEqual(8);
  await customerName.press("Escape");
  await expect(intake).toBeVisible();
  await expect(match).toBeHidden();
  await customerName.fill("Fixt");
  await expect(match).toBeVisible();
  await customerName.press("ArrowDown");
  await expect(match).toHaveAttribute("aria-selected", "true");
  await customerName.press("Enter");
  await expect(intake.getByLabel("Mobile number")).toHaveValue("9876543210");
  await customerName.fill("Fixt");
  await match.click();
  await expect(customerName).toHaveValue("Fixture Customer");
  await expect(intake.getByLabel("Email address")).toHaveValue("fixture@example.com");
  await intake.getByLabel("Item").selectOption("MILK-500");
  await intake.getByLabel("Fulfilment").selectOption("delivery");
  await expect(intake.getByLabel("Delivery address")).toBeVisible();
  await expect(intake.getByLabel("Delivery PIN")).toHaveAttribute("required", "");
  await intake.getByLabel("Fulfilment").selectOption("pickup");
  await expect(intake.getByLabel("Delivery address")).toBeHidden();
  await intake.getByLabel("Payment mode").selectOption("cash");
  await intake.getByLabel("Amount received").fill("240");
  await intake.getByLabel("Discount given").fill("25");
  await expect(intake.getByLabel("Received by")).toHaveValue("MW");
  expect(await intake.evaluate(dialog => dialog.scrollWidth)).toBeLessThanOrEqual(320);
  await intake.getByRole("button", { name: "Save offline order" }).click();
  await expect(intake).toBeHidden();
  await expect(page.getByRole("button", { name: "Unassigned (1)" })).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator("#dispatch-list-items")).toContainText("1 × 500 ml");
});

test("staff dispatch sessions require a valid key, stay scoped to dispatch and bind the staff name", async () => {
  const fixture = database();
  checkout(fixture);
  const key = "0123456";
  const secret = "c".repeat(64);
  const fixturePin = (actor, pin) => createHmac("sha256", secret).update(`dispatch-pin:${actor}:${pin}`).digest("hex");
  const env = {
    COMMERCE_DB: fixture.db, FULFILMENT_OPERATIONS_ENABLED: "true",
    DISPATCH_STAFF_CREDENTIALS: JSON.stringify({
      secret, SK: fixturePin("SK", "0567890"), MW: fixturePin("MW", key), KS: fixturePin("KS", "0789012")
    })
  };
  const origin = "https://hellohoneybunny.com";
  const request = (data, auth = {}, page = "/api/admin/dispatch", from = origin) => onRequest({
    request: new Request(origin + page, { method: "POST",
      headers: { "Content-Type": "application/json", Origin: from, ...auth },
      body: JSON.stringify(data) }), env
  });
  try {
    expect((await request({ action: "UNLOCK", actor: "MW" })).status).toBe(401);
    expect((await request({ action: "UNLOCK", actor: "SK" }, { Authorization: `Bearer ${key}` })).status).toBe(401);
    const signedIn = await request({ action: "UNLOCK", actor: "MW" }, { Authorization: `Bearer ${key}` });
    expect(signedIn.status).toBe(200);
    const cookie = signedIn.headers.get("set-cookie");
    expect(cookie).toContain("Max-Age=14400; Path=/; Secure; HttpOnly; SameSite=Strict");
    const auth = { Cookie: cookie.split(";")[0] };
    expect((await request({ action: "QUEUE" }, { Cookie: auth.Cookie.replace("=MW.", "=SK.") })).status).toBe(401);
    expect((await request({ action: "QUEUE" }, auth, undefined, "https://elsewhere.example")).status).toBe(401);
    expect((await request({ action: "QUEUE" }, auth, "/api/admin/inventory")).status).toBe(401);
    expect(await (await request({ action: "SESSION" }, auth)).json()).toEqual({ actor: "MW" });
    const orderRequest = { reference: "request-fixture" };
    expect(await (await request(orderRequest, auth)).json()).toMatchObject({ customerName: null, customerEmail: null });
    fixture.insert("UPDATE checkout_requests SET snapshot=? WHERE id=?", JSON.stringify({
      checkoutContact: { name: "Fixture Buyer", email: "buyer@example.com" }
    }), "request-fixture");
    fixture.insert("INSERT INTO payments (id,order_id,amount_paise,captured_at) VALUES ('pay_fixture','order-fixture',26500,1893588000)");
    fixture.insert("INSERT INTO payment_methods VALUES ('pay_fixture','upi')");
    expect((await request(orderRequest)).status).toBe(401);
    expect(await (await request(orderRequest, auth)).json()).toMatchObject({
      customerName: "Fixture Buyer", customerEmail: "buyer@example.com",
      orderItems: [{ productId: "MILK-500", packMl: 500, quantity: 1 }],
      payment: { id: "pay_fixture", amount_paise: 26500, captured_at: 1893588000, method: "upi" }
    });
    const timingRequest = { ...orderRequest, action: "TIMING" };
    expect((await request(timingRequest)).status).toBe(401);
    expect(await (await request(timingRequest, auth)).json()).toMatchObject({
      startedAt: 1893588000, startedFrom: "payment", endedAt: null, endStatus: null
    });
    const placedAt = Math.floor(Date.now() / 1000) - 3600;
    fixture.insert("UPDATE checkout_requests SET snapshot=json_set(snapshot,'$.checkoutContact.submittedAt',?) WHERE id=?", placedAt, "request-fixture");
    expect(await (await request(timingRequest, auth)).json()).toMatchObject({ startedAt: placedAt, startedFrom: "order" });
    const { body: paymentSummary } = await (await request(orderRequest, auth)).json();
    expect(paymentSummary).toContain("1 × Fresh goat milk (500 ml)");
    expect(paymentSummary).toMatch(/Total paid: ₹265\.00/);
    expect(paymentSummary).toContain("Payment reference: pay_fixture");
    expect(paymentSummary).not.toContain("order-status");
    const action = await request({ reference: "request-fixture", action: "CLAIM", actor: "SK", note: "" }, auth);
    expect(action.status).toBe(200);
    expect((await action.json()).owner).toBe("MW");
    fixture.insert("UPDATE orders SET payment_status='REFUNDED' WHERE id='order-fixture'");
    const cancelled = await (await request(timingRequest, auth)).json();
    expect(cancelled).toMatchObject({ endStatus: "cancelled", endedAt: expect.any(Number) });
    fixture.insert("UPDATE fulfilment_work SET updated_at=? WHERE order_id='order-fixture'", cancelled.endedAt - 10);
    expect((await request({ ...orderRequest, action: "CUSTOMER_NOTIFIED", note: "" }, auth)).status).toBe(200);
    expect(await (await request(timingRequest, auth)).json()).toMatchObject({ endedAt: cancelled.endedAt - 10 });
    expect((await request({ action: "LOCK" }, auth)).headers.get("set-cookie")).toContain("Max-Age=0");
    for (let i = 0; i < 5; i++) {
      expect((await request({ action: "UNLOCK", actor: "KS" }, { Authorization: "Bearer 0000000" })).status).toBe(401);
    }
    expect((await request({ action: "UNLOCK", actor: "KS" }, { Authorization: "Bearer 0789012" })).status).toBe(429);
  } finally {
    fixture.sqlite.close();
  }
});
test("offline paid orders are retry-safe, reserve stock, enter dispatch and project to Web Orders", async () => {
  const { sqlite, db, insert } = database();
  insert("INSERT INTO checkout_stock(product_id,available) VALUES ('MILK-500',3)");
  const secret = "d".repeat(64);
  const digest = createHmac("sha256", secret).update("dispatch-pin:SK:0123456").digest("hex");
  const env = { COMMERCE_DB: db, FULFILMENT_OPERATIONS_ENABLED: "true",
    DISPATCH_STAFF_CREDENTIALS: JSON.stringify({ secret, SK: digest, MW: "a".repeat(64), KS: "b".repeat(64) }) };
  const origin = "https://hellohoneybunny.com";
  const send = (body, auth = {}) => onRequest({ env, request: new Request(origin + "/api/admin/dispatch", {
    method: "POST", headers: { "Content-Type": "application/json", Origin: origin, ...auth }, body: JSON.stringify(body)
  }) });
  try {
    const record = { action: "NEW_ORDER", requestId: "f0000000-0000-4000-8000-000000000001",
      name: "Offline Customer", phone: "+91 98765 43210", email: "fixture@example.com", paymentMode: "upi",
      paymentReference: "TX-FIXTURE-01", receivedBy: "MW", method: "delivery", address: "Fixture destination",
      pin: "411008", productId: "MILK-500", quantity: "2", paid: "495", discount: "35", deliveryFee: "36" };
    expect((await send(record)).status).toBe(401);
    const session = await send({ action: "UNLOCK", actor: "SK" }, { Authorization: "Bearer 0123456" });
    const auth = { Cookie: session.headers.get("set-cookie").split(";")[0] };
    const first = await send(record, auth);
    expect(first.status).toBe(201);
    const { reference } = await first.json();
    expect((await send({ action: "FIND_CUSTOMERS", query: "offline" })).status).toBe(401);
    const matches = await send({ action: "FIND_CUSTOMERS", query: "LINE cus" }, auth);
    expect(matches.headers.get("cache-control")).toBe("no-store");
    expect(await matches.json()).toEqual({ customers: [{ name: "Offline Customer", phone: "+919876543210",
      email: "fixture@example.com", address: "Fixture destination", pin: "411008", method: "delivery" }] });
    expect(await (await send({ action: "FIND_CUSTOMERS", query: "%_" }, auth)).json()).toEqual({ customers: [] });

    expect(await (await send(record, auth)).json()).toEqual({ reference, needsStockReview: false });
    const other = { ...record, requestId: "f0000000-0000-4000-8000-000000000002" };
    expect((await send({ ...other, quantity: "1" }, auth)).status).toBe(409);
    expect(sqlite.prepare("SELECT available FROM checkout_stock WHERE product_id='MILK-500'").get().available).toBe(1);
    expect(sqlite.prepare("SELECT COUNT(*) AS n FROM orders").get().n).toBe(1);
    expect(await (await send({ action: "QUEUE" }, auth)).json()).toMatchObject({
      orders: [{ reference, owner: null, stage: "WAITING", quantity: 2, customerName: "Offline Customer", placedAt: expect.any(Number) }]
    });
    expect(await (await send({ reference }, auth)).json()).toMatchObject({
      customerName: "Offline Customer", recipient: "+919876543210", receivedBy: "MW", discountPaise: 3500,
      payment: { id: "TX-FIXTURE-01", amount_paise: 49500, method: "upi" }
    });
    const { rows } = await workbookBridge(db, {}, { action: "poll" });
    const sheetRow = rows.find(row => row.tab === "Web Orders");
    expect(sheetRow.values.slice(33)).toEqual(["Offline", "upi", "TX-FIXTURE-01", 35, "MW"]);
    expect(sheetRow.values.slice(14, 17)).toEqual(["Offline Customer", "fixture@example.com", "+919876543210"]);
    expect(await (await send({ reference, action: "CLAIM", note: "" }, auth)).json()).toMatchObject({ owner: "SK", receivedBy: "MW" });
    insert("UPDATE orders SET fulfilment_status='DELIVERED' WHERE id=?", reference);
    expect(await (await send({ action: "QUEUE" }, auth)).json()).toMatchObject({
      orders: [],
      completed: [{ reference, owner: "SK", status: "DELIVERED", completedAt: expect.any(Number) }]
    });
    const porterOrder = { ...other, paymentReference: "TX-FIXTURE-02", method: "courier",
      phone: "\u200e+91\u202f98765\u200b 43210", email: "", paid: "350", discount: "50" };
    const invalidPhone = await send({ ...porterOrder, phone: "+91 98765 abcde" }, auth);
    expect(invalidPhone.status).toBe(400);
    expect((await invalidPhone.json()).error).toContain("10-digit Indian mobile number");
    const reviewOrder = await send(porterOrder, auth);
    expect(reviewOrder.status).toBe(201);
    const review = await reviewOrder.json();
    expect(review.needsStockReview).toBe(true);
    expect(await (await send({ reference: review.reference }, auth)).json()).toMatchObject({
      recipient: "+919876543210", details: { method: "courier" }, discountPaise: 5000,
      payment: { amount_paise: 35000 }
    });
    expect(sqlite.prepare("SELECT available FROM checkout_stock WHERE product_id='MILK-500'").get().available).toBe(1);
    await send({ reference: review.reference, action: "CLAIM", note: "" }, auth);
    const confirm = { reference: review.reference, action: "CONFIRM_STOCK", note: "" };
    expect((await send(confirm, auth)).status).toBe(409);
    insert("UPDATE checkout_stock SET available=2 WHERE product_id='MILK-500'");
    expect(await (await send(confirm, auth)).json()).toMatchObject({ details: { fulfilment: "CONFIRMED" } });
    expect(sqlite.prepare("SELECT available FROM checkout_stock WHERE product_id='MILK-500'").get().available).toBe(0);
  } finally {
    sqlite.close();
  }
});

test("the workbook receives only operational fields, then acknowledges sync and mail",async()=>{
  const fixture=database();
  const { sqlite,db,insert }=fixture;
  checkout(fixture);
  insert("INSERT INTO sync_jobs(id,entity_type,entity_id,next_attempt_at) VALUES ('order:fixture','order','order-fixture',0)");
  const config={};
  const pending=await workbookBridge(db,config,{action:"poll",emailReady:true});
  expect(pending.rows[0]).toMatchObject({tab:"Web Orders",row:2,attempt:1});
  expect(JSON.stringify(pending)).not.toContain("+910000000000");
  expect(pending.alerts[0]).toMatchObject({reference:"order-fixture",to:"hellohoneybunnyfarms@gmail.com"});
  for (const row of pending.rows) await workbookBridge(db,config,{action:"complete",type:"sheet",id:row.id,attempt:row.attempt});
  for (const mail of pending.alerts) await workbookBridge(db,config,{action:"complete",type:"email",id:mail.id,attempt:mail.attempt,delivered:true});
  expect(await workbookBridge(db,config,{action:"poll",emailReady:true})).toEqual({rows:[],alerts:[]});
  sqlite.close();
});

test("the private workbook updates one checkout row when payment is captured", async () => {
  const fixture = database();
  const { sqlite, db, insert } = fixture;
  try {
    checkout(fixture, "delivery");
    insert("UPDATE checkout_requests SET snapshot=? WHERE id='request-fixture'", JSON.stringify({
      checkoutContact: { name: "Fixture Customer", firstName: "Fixture", lastName: "Customer", email: "buyer@example.com", submittedAt: 1796601600 },
      campaign: { utm_source: "google", utm_medium: "cpc", gclid: "GoogleClick", gbraid: "IosClick" }
    }));
    insert("UPDATE orders SET provider_order_id='order_fixture', payment_status='PROCESSING', fulfilment_status='AWAITING_PAYMENT' WHERE id='order-fixture'");
    await syncJob(db, "order", "order-fixture").run();
    const pending = (await workbookBridge(db, {}, { action: "poll" })).rows[0];
    expect(pending).toMatchObject({ tab: "Web Orders", row: 2 });
    expect(pending.values).toHaveLength(38);
    expect(pending.values.slice(33)).toEqual(["Website", "", "", "", ""]);
    expect(pending.values[12]).toBe("Awaiting payment");
    expect(pending.values.slice(14, 23)).toEqual([
      "Fixture Customer", "buyer@example.com", "+910000000000", "2026-12-07 05:30", "", 1, "google", "cpc", ""
    ]);
    expect(pending.values.slice(27, 33)).toEqual(["GoogleClick", "IosClick", "", "", "Fixture", "Customer"]);
    await workbookBridge(db, {}, { action: "complete", type: "sheet", id: pending.id, attempt: pending.attempt });
    insert("UPDATE orders SET payment_status='CAPTURED', fulfilment_status='CONFIRMED' WHERE id='order-fixture'");
    insert("INSERT INTO payments(id,order_id,amount_paise,captured_at) VALUES ('pay_fixture','order-fixture',31300,1796601660)");
    await syncJob(db, "order", "order-fixture").run();
    const paid = (await workbookBridge(db, {}, { action: "poll" })).rows[0];
    expect(paid.row).toBe(pending.row);
    expect(paid.values[4]).toBe("CAPTURED");
    expect(paid.values[18]).toBe("pay_fixture");
  } finally {
    sqlite.close();
  }
});

test("receipt polling claims one captured order and keeps pickup details out of delivery jobs", async () => {
  const fixture = database();
  const { sqlite, db, insert } = fixture;
  try {
    const now = Math.floor(Date.now()/1000);
    checkout(fixture,"pickup");
    insert("UPDATE checkout_requests SET snapshot=? WHERE id='request-fixture'",JSON.stringify({
      checkoutContact: { name:"Fixture Customer",firstName:"Fixture",email:"buyer@example.com" }
    }));
    insert("UPDATE orders SET provider_order_id='order_fixture',payment_status='PROCESSING' WHERE id='order-fixture'");
    const env = { PICKUP_MAP_URL:"https://maps.app.goo.gl/Fixture" };
    const poll = () => workbookBridge(db,env,{action:"receipts",since:now-60});
    expect(await poll()).toEqual({receipts:[]});
    insert("INSERT INTO payments(id,order_id,amount_paise,captured_at) VALUES ('pay_fixture','order-fixture',26500,?)",now);
    insert("UPDATE orders SET payment_status='CAPTURED' WHERE id='order-fixture'");
    const { receipts:[pickup] } = await poll();
    expect(pickup).toMatchObject({recipient:"buyer@example.com",paymentId:"pay_fixture",providerOrderId:"order_fixture",
      pickupMap:env.PICKUP_MAP_URL,method:"pickup",items:[{quantity:1,unitPaise:26500}]});
    expect(await poll()).toEqual({receipts:[]});
    const complete = outcome => workbookBridge(db,env,{action:"complete",type:"receipt",id:pickup.id,attempt:pickup.attempt,outcome});
    await complete("retry");
    insert("UPDATE customer_order_messages SET next_attempt_at=0 WHERE id=?",pickup.id);
    insert("UPDATE checkout_requests SET method='delivery',address='Fixture address' WHERE id='request-fixture'");
    insert("UPDATE orders SET total_paise=31300 WHERE id='order-fixture'");
    insert("UPDATE payments SET amount_paise=31300 WHERE id='pay_fixture'");
    const { receipts:[delivery] } = await poll();
    expect(delivery).toMatchObject({method:"delivery",totalPaise:31300,deliveryPaise:4800,attempt:2});
    expect(delivery.pickupMap).toBeUndefined();
    await complete("sent");
    expect(sqlite.prepare("SELECT state FROM customer_order_messages WHERE id=?").get(delivery.id).state).toBe("SENDING");
    await workbookBridge(db,env,{action:"complete",type:"receipt",id:delivery.id,attempt:delivery.attempt,outcome:"sent"});
    expect(sqlite.prepare("SELECT state FROM customer_order_messages WHERE id=?").get(delivery.id).state).toBe("ACCEPTED");
    expect(await poll()).toEqual({receipts:[]});
  } finally {
    sqlite.close();
  }
});

test("staff can edit a completed order into a new order with a fresh payment", async ({ page }) => {
  const reference = "completed-fixture";
  let recorded;
  await page.route("**/api/admin/dispatch", route => {
    const body = route.request().postDataJSON();
    if (body.action === "SESSION") return route.fulfill({ json: { actor: "MW" } });
    if (body.action === "QUEUE") return route.fulfill({ json: { orders: [], exceptions: [],
      completed: [{ reference, method: "delivery", status: "DELIVERED", productId: "MILK-500", quantity: 2 }] } });
    if (body.action === "NEW_ORDER") {
      recorded = body;
      return route.fulfill({ status: 201, json: { reference: "offline-fixture" } });
    }
    return route.fulfill({ json: { details: { reference, method: "delivery", payment: "CAPTURED", stage: "DELIVERED", fulfilment: "DELIVERED" },
      customerName: "Repeat Customer", customerEmail: "repeat@example.com", recipient: "+919876543210",
      address: "Fixture delivery address", deliveryPin: "411008", reorderDeliveryFeePaise: 3600,
      orderItems: [{ productId: "MILK-500", quantity: 2 }], payment: { id: "old-payment", amount_paise: 56600, method: "upi" }, body: "" } });
  });
  await page.goto("/staff-dispatch");
  await page.getByRole("button", { name: "Completed (1)" }).click();
  await page.locator("#dispatch-list-items button").click();
  await page.getByRole("button", { name: "Reorder", exact: true }).click();
  const intake = page.getByRole("dialog", { name: "Reorder for customer" });
  await expect(intake.getByLabel("Customer name")).toHaveValue("Repeat Customer");
  await expect(intake.getByLabel("Item")).toHaveValue("MILK-500");
  await expect(intake.getByLabel("Quantity")).toHaveValue("2");
  await expect(intake.getByLabel("Delivery PIN")).toHaveValue("411008");
  await expect(intake.getByLabel("Delivery fee included")).toHaveValue("36");
  await expect(intake.getByLabel("Payment reference")).toHaveValue("");
  await intake.getByLabel("Quantity").fill("1");
  await intake.getByLabel("Amount received").fill("301");
  await intake.getByLabel("Payment mode").selectOption("upi");
  await intake.getByLabel("Payment reference").fill("new-payment");
  await intake.getByRole("button", { name: "Save offline order" }).click();
  await expect(intake).toBeHidden();
  expect(recorded).toMatchObject({ action: "NEW_ORDER", quantity: "1", paid: "301", paymentReference: "new-payment" });
});
