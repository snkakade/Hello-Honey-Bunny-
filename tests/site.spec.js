import { test, expect } from "@playwright/test";
import { googleAddressFixture } from "./fixtures/address-autocomplete.js";
import AxeBuilder from "@axe-core/playwright";
import { readFile } from "node:fs/promises";
import { subscriptionQuote, trialCollectionEstimate, trialDeliveryEstimate, trialDeliveryWindow } from "../src/data/trial.ts";
import { prepareRazorpayOrder } from "../src/server/checkout.ts";
import { oneOffDeliveryPaise } from "../src/server/delivery.ts";

const journalRoutes = ["/journal", "/journal/goat-milk-near-me-pune", "/journal/why-goat-milk-availability-varies-pune", "/journal/goat-milk-benefits-nutrition", "/journal/how-to-buy-fresh-goat-milk-pune", "/journal/goat-milk-vs-cow-milk", "/journal/how-to-store-fresh-goat-milk"];
const canonicalRoutes = ["/", "/fresh-goat-milk", "/try-fresh-goat-milk-in-pune", "/goat-milk-subscription", "/goat-milk-paneer", "/products", "/delivery-areas", "/request-a-batch", "/our-farm", "/for-chefs-and-retailers", ...journalRoutes, "/faqs", "/contact", "/privacy"];
const indexableRoutes = canonicalRoutes;
const viewports = [[360,800],[390,844],[768,1024],[1024,768],[1440,900]];

test("canonical pages have complete, unique SEO and valid structured data", async ({ page }) => {
  const titles = new Set(); const descriptions = new Set();
  for (const route of canonicalRoutes) {
    const response = await page.goto(route); expect(response.status(), route).toBe(200);
    await expect(page.locator("h1"), `${route} one H1`).toHaveCount(1);
    const canonical = page.locator("link[rel='canonical']"); await expect(canonical).toHaveCount(1);
    await expect(canonical).toHaveAttribute("href", `https://hellohoneybunny.com${route}`);
    const title = await page.title(); const description = await page.locator("meta[name='description']").getAttribute("content");
    expect(title).toBeTruthy(); expect(description).toBeTruthy(); expect(titles.has(title), `${route} unique title`).toBeFalsy(); expect(descriptions.has(description), `${route} unique description`).toBeFalsy(); titles.add(title); descriptions.add(description);
    const blocks = await page.locator("script[type='application/ld+json']").allTextContents(); blocks.forEach((block) => expect(() => JSON.parse(block)).not.toThrow());
  }
});

test("commercial pages retain their canonical titles and headings", async ({ page }) => {
  const protectedPages = [
    ["/", "Small-Batch Goat Dairy Near Pune | Hello Honey Bunny", "Fresh goat milk and paneer"],
    ["/try-fresh-goat-milk-in-pune", "Buy Goat Milk in Pune | Hello Honey Bunny", "Buy goat milk in Pune"],
    ["/delivery-areas", "Goat Milk Delivery in Pune & Nearby PCMC | Hello Honey Bunny", "Goat milk delivery requests across Pune and nearby PCMC"],
    ["/our-farm", "About Our Goat Dairy Near Pune | Hello Honey Bunny", "A small goat dairy in Kunjirwadi near Pune"]
  ];
  for (const [route, title, h1] of protectedPages) {
    await page.goto(route);
    await expect(page).toHaveTitle(title);
    await expect(page.locator("h1")).toHaveText(h1);
    await expect(page.locator("link[rel='canonical']")).toHaveAttribute("href", `https://hellohoneybunny.com${route}`);
  }
});

test("published journal articles expose visible authorship, sources where required and Article schema", async ({ page }) => {
  for (const route of journalRoutes.slice(1)) {
    await page.goto(route);
    await expect(page.locator(".article-byline")).toContainText("Written by Hello Honey Bunny");
    const schemas = (await page.locator("script[type='application/ld+json']").allTextContents()).map((item) => JSON.parse(item));
    expect(schemas.some((item) => item["@type"] === "Article" && item.mainEntityOfPage === `https://hellohoneybunny.com${route}`), route).toBeTruthy();
    await expect(page.locator("main")).not.toContainText("Reviewed by");
    const packs = page.getByRole("region", { name: /^(Order )?Fresh goat milk$/i });
    await expect(packs).toHaveCount(2);
    for (const card of await packs.all()) {
      await expect(card.getByRole("link", { name: "Buy now, 500 ml fresh goat milk" })).toHaveAttribute("href", "/fresh-goat-milk?pack=500#trial-request");
      await expect(card.getByRole("link", { name: "Buy now, 1 litre fresh goat milk" })).toHaveAttribute("href", "/fresh-goat-milk?pack=1000#trial-request");
    }
  }
  await page.goto("/journal/goat-milk-benefits-nutrition");
  await expect(page.locator(".article-sources")).toContainText("Sources and further reading");
  await expect(page.locator("main")).toContainText("does not claim that goat milk increases platelet counts");
});

test("internal links are canonical, valid and do not use placeholders", async ({ page, request }) => {
  const links = new Set();
  for (const route of canonicalRoutes) { await page.goto(route); const hrefs = await page.locator("a[href]").evaluateAll((items) => items.map((item) => item.getAttribute("href"))); hrefs.filter((href) => href?.startsWith("/")).forEach((href) => links.add(href.split("#")[0].split("?")[0] || "/")); expect(hrefs.some((href) => href === "#"), `${route} placeholder link`).toBeFalsy(); expect(hrefs.some((href) => href?.startsWith("/") && href.includes(".html")), `${route} internal html link`).toBeFalsy(); }
  for (const href of links) { const response = await request.get(href); expect(response.status(), href).toBe(200); }
});

test("sitemap and robots expose canonical production URLs only", async ({ request }) => {
  const sitemap = await (await request.get("/sitemap.xml")).text(); const robots = await (await request.get("/robots.txt")).text();
  expect(robots).toContain("https://hellohoneybunny.com/sitemap.xml");
  for (const route of indexableRoutes) expect(sitemap).toContain(`<loc>https://hellohoneybunny.com${route}</loc>`);
  expect(sitemap).not.toContain(".html"); expect(sitemap).not.toContain("/404");
  expect(sitemap).not.toContain("/try-goat-milk");
});

test("the organic milk page restores WhatsApp enquiries with current FAQs and contact links", async ({ page }) => {
  await page.goto("/fresh-goat-milk");
  await expect(page).toHaveURL(/\/fresh-goat-milk$/);
  await expect(page.locator("link[rel=canonical]")).toHaveAttribute("href", "https://hellohoneybunny.com/fresh-goat-milk");
  await expect(page.locator("[data-order-mode]")).toHaveAttribute("data-order-mode", "whatsapp");
  await expect(page.locator("#trial-payment-form")).toHaveCount(0);
  const faq = page.locator("#milk-faqs");
  const titles = await faq.locator("summary").allTextContents();
  expect(titles).toHaveLength(14);
  expect(titles).not.toContain("How does delivery work for goat milk in Pune?");
  const certification = faq.locator("details").filter({ hasText: "Can I buy organic goat milk?" });
  await certification.locator("summary").click();
  await expect(certification.locator("p")).toHaveText("We’re working toward organic certification. We feed our goats natural feed without synthetic additives.");
  expect(new Set(titles).size).toBe(titles.length);
  expect(titles).toEqual(expect.arrayContaining([
    "Where can I find fresh goat milk near me?", "Where can I collect fresh goat milk?", "Can I request goat milk every week?",
    "What does fresh goat milk taste like?", "Is bakri ka doodh the same as goat milk?"
  ]));
  await expect(faq.locator("details[lang=hi] summary")).toHaveCount(1);
  await expect(faq.locator("details[lang=mr] summary")).toHaveCount(1);
  const headerLink = page.locator("header a[aria-current=page]").first();
  await expect(headerLink).toHaveAttribute("href", "/fresh-goat-milk?ref=header");
  for (const width of [320, 768, 1024, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    const email = page.locator("footer .footer-email");
    const whatsapp = page.locator("footer .footer-whatsapp");
    const phone = page.getByRole("link", { name: "Call +91 74984 31371" });
    await expect(phone).toBeVisible();
    await expect(phone).toHaveAttribute("href", "tel:+917498431371");
    await expect(email).toHaveAttribute("href", "mailto:hellohoneybunnyfarms@gmail.com");
    await expect(email).toHaveText("hellohoneybunnyfarms@gmail.com");
    await expect(whatsapp).toHaveText("Check on WhatsApp");
    await expect(whatsapp).toHaveCSS("justify-content", "center");
    const card = await page.locator("footer .footer-contact").boundingBox();
    const link = await email.boundingBox();
    expect(link.x + link.width).toBeLessThanOrEqual(card.x + card.width);
    const phoneLink = await phone.boundingBox();
    expect(phoneLink.x + phoneLink.width).toBeLessThanOrEqual(card.x + card.width);
  }
});

test("organic milk checkout sends collection enquiries to WhatsApp without online payment", async ({ page }) => {
  await page.route("**/api/delivery-estimate**", route => route.fulfill({ json: { deliveryFeePaise: 3600 } }));
  await page.goto("/fresh-goat-milk?pack=1000#trial-request");
  await expect(page.getByRole("radio", { name: "1 litre", exact: true })).toBeChecked();
  await page.locator("#trial-form button[type=submit]").click();
  await expect(page.locator("#fresh-milk-checkout")).toBeVisible();
  await page.getByRole("radio", { name: /Pick it up/ }).check();
  const messageRequest = page.waitForRequest(request => request.url().startsWith("https://wa.me/"));
  await page.route("https://wa.me/**", route => route.fulfill({ body: "WhatsApp enquiry captured by test" }));
  await page.getByRole("button", { name: "Continue on WhatsApp" }).click();
  const url = new URL((await messageRequest).url());
  expect(url.pathname).toBe("/917498431371");
  expect(url.searchParams.get("text")).toContain("*Pack:* 1 litre");
  expect(url.searchParams.get("text")).toContain("*Fulfilment:* Customer pickup");
  expect(url.searchParams.get("text")).toContain("₹400");
});

test("milk buying page is indexable and prepares a qualified milk enquiry", async ({ page }) => {
  await page.route("**/api/checkout/guest-options", route => route.fulfill({ json: route.request().postDataJSON().pinCode === "411008" ? { enabled: true, deliveryAvailable: true, stockAvailable: true, subtotalPaise: 26500, deliveryFeePaise: 7050 } : { enabled: false, deliveryAvailable: false } }));
  await page.route(/google(tagmanager|analytics)\.com/, (route) => route.abort());
  await page.route("https://wa.me/**", (route) => route.fulfill({ body: "WhatsApp handoff" }));
  const response = await page.goto("/try-fresh-goat-milk-in-pune"); expect(response.status()).toBe(200);
  await expect(page.locator("h1")).toHaveText("Buy goat milk in Pune");
  await expect(page.locator("meta[name='robots']")).toHaveAttribute("content", "index, follow");
  await expect(page.locator("link[rel='canonical']")).toHaveAttribute("href", "https://hellohoneybunny.com/try-fresh-goat-milk-in-pune");
  await expect(page.locator("main")).toContainText("One-time orders and subscriptions");
  const hero = page.getByRole("region", { name: "Buy goat milk in Pune" });
  await expect(hero).not.toContainText("5.0");
  await expect(page.locator("main")).not.toContainText("Fictional example");
  await expect(hero.getByText("Keep refrigerated and follow the guidance for your batch.", { exact: true })).toBeVisible();
  const payment = hero.getByRole("region", { name: "Payment methods" });
  for (const name of ["UPI", "Visa", "Mastercard", "RuPay"]) {
    await expect(payment.getByRole("img", { name, exact: true })).toBeVisible();
  }
  const logos = payment.locator("img");
  await expect(logos).toHaveCount(4);
  await logos.last().scrollIntoViewIfNeeded();
  await expect.poll(() => logos.evaluateAll(images => images.every(image => image.naturalWidth > 0))).toBe(true);
  await expect(page.getByRole("radio", { name: "500 ml" })).toBeChecked();
  await expect(page.locator("#trial-pack-price")).toHaveText("₹265");
  await expect(page.getByRole("banner").getByRole("link", { name: "Check Current Batch" })).toHaveCount(0);

  const gallery = page.getByRole("region", { name: "Goat milk product gallery" });
  await expect(gallery.getByRole("link")).toHaveCount(4);
  await expect(gallery.locator("figcaption")).toHaveCount(0);
  await expect(gallery.getByAltText("Two bottles of fresh goat milk with Hello Honey Bunny labels")).toBeVisible();
  await expect(gallery).not.toContainText("Packaging mockup");
  await expect(gallery.getByRole("link", { name: "Pack sizes", exact: true })).toHaveText("");
  await expect(gallery.getByRole("link", { name: "Pack sizes", exact: true })).toHaveAttribute("aria-current", "true");
  await gallery.getByRole("button", { name: "Next product image" }).click();
  await expect(gallery.getByRole("link", { name: "Milk & storage", exact: true })).toHaveAttribute("aria-current", "true");
  await gallery.getByRole("link", { name: "Goat vs cow", exact: true }).click();
  await expect(gallery.getByRole("link", { name: "Goat vs cow", exact: true })).toHaveAttribute("aria-current", "true");
  await gallery.getByRole("button", { name: "Next product image" }).click();
  await expect(gallery.getByRole("link", { name: "Pack sizes", exact: true })).toHaveAttribute("aria-current", "true");

  for (const [label, detail] of [
    ["Pack offers", "₹130 less than two 500 ml packs"],
    ["Quality and storage", "the seal is intact"],
    ["Goat milk vs cow milk", "Both goat and cow milk contain protein, calcium and lactose."]
  ]) {
    const summary = page.locator("summary").getByText(label, { exact: true });
    const content = page.getByText(detail, { exact: false });
    await expect(content).toBeHidden();
    await summary.click();
    await expect(content).toBeVisible();
    await summary.click();
    await expect(content).toBeHidden();
  }

  const checkDelivery = page.getByRole("button", { name: "Check delivery PIN code" });
  const pin = page.getByLabel("Delivery PIN code");
  const result = page.locator("#trial-pin-result");

  await page.locator("summary").getByText("Pack offers", { exact: true }).click();
  await page.getByRole("link", { name: "Select 1 litre" }).click();
  await expect(page.getByRole("radio", { name: "1 litre" })).toBeChecked();
  await expect(page.getByRole("radio", { name: "1 litre" })).toBeFocused();
  await expect(page.locator("#trial-pack-price")).toHaveText("₹400");

  await page.locator("summary").getByText("Delivery and pickup", { exact: true }).click();
  await page.getByRole("link", { name: "Check my delivery PIN code" }).click();
  await expect(pin).toBeFocused();
  await expect(page.getByRole("link", { name: "Request paneer" })).toHaveAttribute("href", "/request-a-batch?product=fresh-goat-milk");

  await checkDelivery.click();
  await expect(pin).toBeFocused();
  await expect(result).toHaveText("Enter a valid delivery PIN code.");
  await pin.fill("41103");
  await checkDelivery.click();
  await expect(result).toHaveText("Enter a valid delivery PIN code.");
  await expect(page).toHaveURL(/\/try-fresh-goat-milk-in-pune$/);

  await pin.fill("400001");
  await expect(result).toContainText("Online checkout isn’t available");
  await expect(page.getByRole("button", { name: "Ask on WhatsApp" })).toBeVisible();

  await pin.fill("411555");
  await expect(result).toContainText("Online checkout isn’t available");
  await expect(page.getByRole("button", { name: "Ask on WhatsApp" })).toBeVisible();

  await pin.fill("41103");
  await expect(result).toBeEmpty();
  await expect(checkDelivery).toBeVisible();
  await pin.fill("411038");
  await expect(result).toContainText("Online checkout isn’t available");
  await expect(page).toHaveURL(/\/try-fresh-goat-milk-in-pune$/);

  await pin.fill("412201");
  await expect(result).toContainText("Online checkout isn’t available");
  await expect(page.getByRole("button", { name: "Ask on WhatsApp" })).toBeVisible();

  await pin.fill("411008");
  await expect(page.getByRole("button", { name: "Continue to checkout" })).toBeVisible();
  await expect(page.locator("#trial-form")).not.toContainText("₹70.50");
  await expect(result.getByText("Delivery Available", { exact: false })).toBeVisible();
  await expect(result).toHaveText("✓ Delivery Available");
  await expect(result).toHaveAttribute("data-state", "possible_route");
  await expect(pin).toBeFocused();
  await expect(page).toHaveURL(/\/try-fresh-goat-milk-in-pune$/);

  const handoffs = [];
  await page.exposeFunction("captureTrialHandoff", (parameters) => handoffs.push(parameters));
  await page.evaluate(() => {
    const track = window.hhbTrack;
    window.hhbTrack = (event, parameters) => {
      if (event === "batch_request_handoff") window.captureTrialHandoff(parameters);
      track?.(event, parameters);
    };
  });

  await page.getByRole("radio", { name: "1 litre" }).check();
  await expect(page.locator("#trial-pack-price")).toHaveText("₹400");
  await expect(page.getByRole("button", { name: "Continue to checkout" })).toBeVisible();
  await pin.fill("411038");
  await page.getByRole("button", { name: "Ask on WhatsApp" }).click();
  await expect(page).toHaveURL(/^https:\/\/wa\.me\//);
  const message = new URL(page.url()).searchParams.get("text");
  expect(message).toBe([
    "Hello, I’d like to order fresh goat milk.",
    "",
    "Pack: 1 litre × 1",
    "Listed price: ₹400",
    "Delivery PIN: 411038",
    "",
    "Please confirm availability, the final total, and delivery or pickup timing."
  ].join("\n"));
  expect(handoffs).toEqual([{
    form_type: "first_batch",
    product_id: "fresh-goat-milk",
    pack_size: "1 litre",
    cta_location: "trial_order",
    contact_method: "whatsapp",
    service_area_context: "manual_check"
  }]);
});

test("delivery and pickup give realistic estimates across midnight and the 8 pm cutoff", async ({ page }) => {
  expect(trialDeliveryWindow(new Date("2026-11-30T19:59:59+05:30"))).toMatchObject({ serviceDate: "2026-11-30", sameDay: true });
  expect(trialDeliveryWindow(new Date("2026-11-30T20:00:00+05:30"))).toMatchObject({ serviceDate: "2026-12-01", sameDay: false });
  expect(trialDeliveryWindow(new Date("2026-12-01T00:00:00+05:30"))).toMatchObject({ serviceDate: "2026-12-01", sameDay: true });
  await page.route(/google(tagmanager|analytics)\.com/, route => route.abort());
  await page.route("**/api/delivery-estimate?pin=411008", route => route.fulfill({ json: { feePaise: 4800 } }));
  await page.route("**/api/checkout/guest-options", route => route.fulfill({ json: { enabled: false, subtotalPaise: 26500, deliveryFeePaise: 4800 } }));
  await page.clock.install({ time: new Date("2026-11-30T19:59:00+05:30") });
  await page.goto("/try-fresh-goat-milk-in-pune");
  const overnight = new Date("2026-12-01T00:20:00+05:30");
  expect(trialDeliveryEstimate(overnight)).toBe("Estimated later today. We’ll confirm your window.");
  expect(trialCollectionEstimate(overnight)).toBe("");
  await page.getByLabel("Delivery PIN code").fill("411008");
  await expect(page.locator("#trial-form")).not.toContainText("Estimated");
  await page.getByRole("button", { name: "Continue to checkout" }).click();
  const estimate = page.locator("#trial-checkout-delivery-date");
  const checkout = page.locator("#trial-online-payment");
  await expect(checkout.getByRole("radio", { name: /pick it up/i })).toHaveAccessibleName("Pick it up Baner, Pune · until midnight");
  const porter = checkout.getByRole("radio", { name: /book your own porter/i });
  await expect(porter).toHaveAccessibleName("Book your own Porter Baner, Pune · until midnight");
  await expect(porter.locator("..").locator("img")).toHaveAttribute("src", "/assets/brand/porter.svg");
  await checkout.getByRole("radio", { name: /pick it up/i }).check();
  await expect(checkout.locator("#trial-collection-note")).toHaveText("We’ll send the handover details on WhatsApp once your order is confirmed.");
  await expect(estimate).toHaveText("Estimated within 2 hours of payment, subject to stock.");
  await page.clock.fastForward(60_000);
  await expect(estimate).toHaveText("Estimated tomorrow.");
  await page.getByRole("button", { name: "Back to pack" }).click();
});

test("subscription choices show a four-week total and bottle-return credit and hand off for a quote", async ({ page }) => {
  await page.route(/google(tagmanager|analytics)\.com/, route => route.abort());
  await page.route("**/api/subscription-checkout/options", route => route.fulfill({ json: { eligible: false, enabled: false } }));
  await page.route("https://wa.me/**", route => route.fulfill({ body: "WhatsApp handoff" }));
  await page.goto("/try-fresh-goat-milk-in-pune");
  const size = page.getByLabel("Size per delivery");
  const frequency = page.getByLabel("Frequency", { exact: true });
  const subtotal = page.locator("#trial-pack-price");
  const summary = page.locator("#trial-plan-summary");
  await expect(size).toBeHidden();
  await page.getByRole("radio", { name: "Subscription" }).check();
  await expect(size).toBeVisible();

  for (const [pack, cadence, count, total] of [
    ["500", "twice_weekly", 8, "₹1,960"],
    ["1000", "twice_weekly", 8, "₹2,680"],
    ["500", "daily", 28, "₹6,860"],
    ["500", "alternate_days", 14, "₹3,430"],
    ["1000", "daily", 28, "₹9,380"],
    ["1000", "alternate_days", 14, "₹4,690"]
  ]) {
    await size.selectOption(pack);
    await frequency.selectOption(cadence);
    await expect(subtotal).toHaveText(total);
    await expect(summary.locator("p").first()).toHaveText(`${count} deliveries · ₹15 per delivery, included`);
  }
  await expect(summary).toContainText("Return your glass bottles to receive a credit note for the delivery fee.");

  await page.getByLabel("Delivery PIN code").fill("411008");
  await page.getByRole("radio", { name: "500 ml", exact: true }).check();
  await expect(size).toBeHidden();
  await expect(summary).toBeHidden();
  await expect(subtotal).toHaveText("₹265");
  await page.getByRole("radio", { name: "Subscription" }).check();
  await expect(size).toHaveValue("1000");
  await expect(frequency).toHaveValue("alternate_days");
  await page.getByRole("button", { name: "Ask on WhatsApp" }).click();
  await expect(page).toHaveURL(/^https:\/\/wa\.me\//);
  const message = new URL(page.url()).searchParams.get("text");
  expect(message).toContain("Pack per delivery: 1,000 ml");
  expect(message).toContain("Frequency: Alternate days");
  expect(message).toContain("Four-week plan: 14 deliveries");
  expect(message).toContain("Plan price: ₹4,690 including ₹210 delivery");
  expect(message).toContain("Delivery PIN: 411008");
});

test("sheet-listed twice-weekly subscription opens a Razorpay mandate with the selected plan", async ({ page }) => {
  await page.route("**/api/address-search", route => route.fulfill({ json: { key: "fixture" } }));
  await page.route("https://maps.googleapis.com/maps/api/js?**", route => route.fulfill({
    contentType: "application/javascript",
    body: googleAddressFixture("Fixture Building", "411005")
  }));
  const options = { eligible: true, enabled: true, mode: "test", cycleCount: 6, drops: 8,
    totalPaise: 196000, subtotalPaise: 184000, deliveryFeePaise: 12000 };
  await page.route("**/api/subscription-checkout/options", route => {
    expect(route.request().postDataJSON()).toMatchObject({ planId: "HHB-500-W8-V1" });
    return route.fulfill({ json: options });
  });
  await page.route("**/api/subscription-checkout/create", route => {
    expect(route.request().postDataJSON()).toMatchObject({
      planId: "HHB-500-W8-V1", pinCode: "411005", totalPaise: 196000, cycleCount: 6, accepted: true, firstName: "Fixture", lastName: "Customer", house: "Flat 2", mapLocation: "Fixture Building"
    });
    return route.fulfill({ json: { subscriptionId: "fixture", providerSubscriptionId: "sub_fixture", keyId: "rzp_test_fixture" } });
  });
  await page.route("**/api/subscription-checkout/status", route => route.fulfill({ json: { mandateStatus: "active", funded: true } }));
  await page.route("**/api/subscription-checkout/verify", route => {
    expect(route.request().postDataJSON()).toMatchObject({ razorpay_subscription_id: "sub_fixture" });
    return route.fulfill({ json: { mandateStatus: "active", funded: true } });
  });
  await page.route("https://checkout.razorpay.com/v1/checkout.js", route => route.fulfill({
    contentType: "application/javascript",
    body: `window.Razorpay = class {
      constructor(options) { this.options = options; }
      on() {}
      open() { this.options.handler({ razorpay_subscription_id: this.options.subscription_id, razorpay_payment_id: "pay_fixture", razorpay_signature: "fixture" }); }
    };`
  }));
  await page.goto("/try-fresh-goat-milk-in-pune");
  await page.getByRole("radio", { name: "Subscription" }).check();
  await page.getByLabel("Frequency", { exact: true }).selectOption("twice_weekly");
  await page.getByLabel("Delivery PIN code").fill("411016");
  await page.getByRole("button", { name: "Continue to checkout" }).click();
  const panel = page.getByRole("region", { name: "Subscription checkout" });
  await expect(panel).toContainText("₹1,960");
  await expect(panel).toContainText("Delivery dates and time will be shared once order is confirmed");
  await expect(panel).not.toContainText(/automatic payments|Renewals\./);
  await panel.getByLabel("First name").fill("Fixture");
  await panel.getByLabel("Last name").fill("Customer");
  await panel.getByLabel("Mobile number").fill("9990000000");
  const search = panel.getByRole("combobox", { name: "Search delivery address" });
  await search.fill("Fixture");
  await expect(panel.getByRole("listbox")).toBeVisible();
  await search.press("ArrowDown");
  await search.press("Enter");
  await expect(panel.getByRole("listbox")).toBeHidden();
  await expect(panel.getByLabel("Delivery address", { exact: true })).toHaveValue("Fixture Building, Pune, 411005");
  await expect(panel.locator("[data-address-search-status]")).toHaveText("PIN updated to 411005");
  await expect(panel.getByLabel("Building or landmark")).toHaveValue("Fixture Building");
  await panel.getByLabel("House name or house/flat number").fill("Flat 2");
  await panel.getByRole("checkbox", { name: /6 billing cycles/ }).check();
  await panel.getByRole("button", { name: "Subscribe with Razorpay" }).click();
  await expect(page).toHaveURL(/\/checkout-success\?type=subscription$/);
  await expect(page.getByRole("heading", { name: "Payment successful" })).toBeVisible();
});

test("one-off delivery applies both distance tiers and prorates beyond 10 km", () => {
  expect(oneOffDeliveryPaise(500)).toBe(3600);
  expect(oneOffDeliveryPaise(5000)).toBe(3600);
  expect(oneOffDeliveryPaise(5001)).toBe(7200);
  expect(oneOffDeliveryPaise(10000)).toBe(7200);
  expect(oneOffDeliveryPaise(12500)).toBe(10200);
  expect(() => oneOffDeliveryPaise(-1)).toThrow();
});

test("approved plan savings use paise and checkout requires a confirmed order and approval", () => {
  expect(subscriptionQuote(500, "alternate_days", { 500: { alternate_days: 350000 } })).toEqual({
    deliveries: 14, pricePaise: 350000, deliveryPaise: 21000, totalPaise: 371000, comparisonPaise: 371000, savingsPaise: 21000
  });
  expect(subscriptionQuote(500, "alternate_days", { 500: { alternate_days: 400000 } }).savingsPaise).toBeNull();
  expect(() => subscriptionQuote(250, "daily")).toThrow("Unknown subscription option");
  const order = { receiptId: "hhb_25", status: "confirmed", totalPaise: 40000 };
  const approval = { approved: true, mode: "test" };
  expect(prepareRazorpayOrder(order, { approved: false })).toBeNull();
  expect(prepareRazorpayOrder({ ...order, status: "requested" }, approval)).toBeNull();
  expect(prepareRazorpayOrder(order, approval)).toEqual({
    mode: "test", payload: { amount: 40000, currency: "INR", receipt: "hhb_25" }
  });
  expect(() => prepareRazorpayOrder({ ...order, totalPaise: 1.5 }, approval)).toThrow();
});

test("subscription hero uses the local delivery artwork", async ({ page }) => {
  await page.goto("/goat-milk-subscription");
  const heroImage = page.locator(".subscription-art img");
  await expect(heroImage).toHaveAttribute("src", "/assets/images/editorial/buy-goat-milk-pune.webp");
  await expect(heroImage).toHaveAttribute("alt", /delivery journey towards Pune/i);
});

test("Cloudflare redirect map is permanent and single hop", async () => {
  const rules = await readFile("public/_redirects", "utf8");
  expect(rules.split("\n")).not.toContain("/fresh-goat-milk /try-fresh-goat-milk-in-pune 301");
  expect(rules.split("\n")).toContain("/fresh-goat-milk/ /fresh-goat-milk 301");
  expect(rules.split("\n")).toContain("/fresh-goat-milk.html /fresh-goat-milk 301");
  const expected = [["/index.html","/"],["/about.html","/our-farm"],["/about","/our-farm"],["/products.html","/products"],["/shop.html","/request-a-batch"],["/shop","/request-a-batch"],["/gallery.html","/our-farm#photos"],["/gallery","/our-farm#photos"],["/faq.html","/faqs"],["/faq","/faqs"],["/contact.html","/contact"]];
  for (const [from,to] of expected) expect(rules).toContain(`${from} ${to} 301`);
  for (const alias of ["/try-goat-milk"]) {
    expect(rules.split("\n")).toContain(`${alias} /try-fresh-goat-milk-in-pune 301`);
  }
});

test("planned products are not orderable or represented as current schema", async ({ page }) => {
  await page.goto("/request-a-batch"); expect(await page.locator("[data-product-id]").allTextContents()).toEqual(expect.arrayContaining([expect.stringContaining("Fresh Goat Milk"),expect.stringContaining("Goat Milk Paneer")])); await expect(page.locator("[data-product-id]")).toHaveCount(2); expect((await page.locator("main").innerText()).toLowerCase()).not.toContain("curd"); expect((await page.locator("main").innerText()).toLowerCase()).not.toContain("cheese");
  for (const route of canonicalRoutes) { await page.goto(route); const schemas = (await page.locator("script[type='application/ld+json']").allTextContents()).join(" "); expect(schemas).not.toContain('"@type":"Offer"'); expect(schemas).not.toContain("InStock"); expect(schemas).not.toContain("Goat Milk Curd"); expect(schemas).not.toContain("Goat Cheese"); }
});

test("batch request validates fields and creates the approved WhatsApp message with fallback", async ({ page }) => {
  await page.addInitScript(() => { window.open = () => null; Object.defineProperty(navigator, "clipboard", { value: { writeText: async (text) => { window.__copied = text; } } }); });
  await page.route("**/api/delivery-estimate?pin=412201", route => route.fulfill({ json: { feePaise: 7050 } }));
  await page.goto("/request-a-batch"); await page.locator("#batch-form button[type='submit']").click(); await expect(page.locator("#request-status")).toContainText("Choose at least one");
  await page.locator("[data-action='increase']").first().click(); await page.locator("#batch-form button[type='submit']").click(); await expect(page.locator("#request-name")).toHaveAttribute("aria-invalid", "true");
  await page.locator("#request-name").fill("Test Customer"); await page.locator("#request-area").fill("412201"); await page.locator("#request-arrangement").selectOption({ label: "Either option" });
  await expect(page.locator("#request-delivery-fee")).toContainText("Estimated delivery to 412201: ₹70.50");
  await expect(page.locator("#request-milk-subtotal")).toHaveText("Subtotal with delivery: ₹335.50");
  await page.locator("#request-arrangement").selectOption({ label: "Pickup, if available" });
  await expect(page.locator("#request-delivery-fee")).toBeHidden();
  await expect(page.locator("#request-milk-subtotal")).toHaveText("Milk subtotal: ₹265 before delivery");
  await page.locator("#request-arrangement").selectOption({ label: "Either option" });
  await page.locator("#request-date").evaluate((input) => { input.removeAttribute("min"); input.value = "2000-01-01"; }); await page.locator("#batch-form button[type='submit']").click(); await expect(page.locator("#request-date-error")).toContainText("today or a future date");
  await page.locator("#request-date").fill(""); await page.locator("#batch-form button[type='submit']").click(); await expect(page.locator("[data-fallback]")).toBeVisible(); const message = await page.locator("[data-request-text]").innerText(); expect(message).toContain("Fresh Goat Milk (500 ml) x 1"); expect(message).toContain("Please confirm current batch availability, final pricing"); expect(message).not.toContain("Hello Hello Honey Bunny"); await page.locator("[data-copy-request]").click(); expect(await page.evaluate(() => window.__copied)).toContain("Fresh Goat Milk (500 ml) x 1");
});

test("Google tag uses Consent Mode v2 and never treats a handoff as a confirmed lead", async ({ page }) => {
  await page.route(/google(tagmanager|analytics)\.com/, (route) => route.fulfill({ contentType: "application/javascript", body: "" }));
  await page.goto("/");
  await expect(page.locator("script[data-google-tag]")).toHaveCount(0);
  await expect(page.locator("script[data-google-tag-manager]")).toHaveCount(0);
  const initialCommands = await page.evaluate(() => window.dataLayer.map((entry) => Array.from(entry)));
  expect(initialCommands).toEqual(expect.arrayContaining([
    expect.arrayContaining(["consent", "default", expect.objectContaining({ analytics_storage: "denied", ad_storage: "denied", ad_user_data: "denied", ad_personalization: "denied" })]),
    expect.arrayContaining(["config", "G-FG3ZSPHSCJ", expect.objectContaining({ send_page_view: false })])
  ]));
  expect(initialCommands.some(entry => entry[0] === "event" && entry[1] === "page_view")).toBeFalsy();
  await page.getByRole("button", { name: "Customise" }).click();
  await page.locator("[data-cookie-manager] input[name=analytics]").check();
  await page.getByRole("button", { name: "Save choices" }).click();
  await expect(page.locator("script[data-google-tag]")).toHaveCount(1);
  await expect(page.locator("script[data-google-tag-manager]")).toHaveAttribute("src", "https://www.googletagmanager.com/gtm.js?id=GTM-MFBLQMHN");
  const consentAndStartup = await page.evaluate(() => {
    const entries = window.dataLayer;
    return {
      update: entries.findIndex(entry => entry[0] === "consent" && entry[1] === "update"),
      startup: entries.findIndex(entry => entry.event === "gtm.js"),
      startups: entries.filter(entry => entry.event === "gtm.js").length
    };
  });
  expect(consentAndStartup.update).toBeGreaterThanOrEqual(0);
  expect(consentAndStartup.startup).toBeGreaterThan(consentAndStartup.update);
  expect(consentAndStartup.startups).toBe(1);
  const whatsapp = page.locator("a[href*='wa.me/']").first();
  await whatsapp.evaluate((link) => link.addEventListener("click", (event) => event.preventDefault(), { once: true }));
  await whatsapp.click();
  const eventCommands = await page.evaluate(() => window.dataLayer.map((entry) => Array.from(entry)).filter((entry) => entry[0] === "event"));
  expect(eventCommands).toEqual(expect.arrayContaining([
    expect.arrayContaining(["event", "whatsapp_click", expect.objectContaining({ destination_hostname: "wa.me", placement: "content" })])
  ]));
  expect(eventCommands).toEqual(expect.arrayContaining([
    expect.arrayContaining(["event", "contact_intent", expect.objectContaining({ contact_method: "whatsapp", content_group: "home" })])
  ]));
  expect(eventCommands.some((entry) => entry[1] === "generate_lead" || entry[1] === "order_enquiry_handoff")).toBeFalsy();
  const longClickId = "test-click_" + "a".repeat(120);
  await page.goto(`/try-fresh-goat-milk-in-pune?utm_source=google&gclid=${longClickId}&pin=411008`);
  await page.getByRole("button", { name: "Cookie settings" }).click();
  await page.getByLabel("Advertising measurement").check();
  await page.getByRole("button", { name: "Save choices" }).click();
  // A new paid landing visit with Advertising consent retains the click ID in the sanitized URL.
  await page.reload();
  const paidViews = await page.evaluate(() => window.hhbGoogleLayer.filter(entry => entry[0] === "event" && entry[1] === "page_view").map(entry => entry[2]));
  expect(paidViews).toHaveLength(1);
  expect(paidViews[0].page_location).toContain(`gclid=${longClickId}`);
  expect(paidViews[0].page_location).not.toContain("411008");

});

test("the pickup and delivery guide links directly to checkout and reports buying intent", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("hhb_consent_v2", JSON.stringify({
    analytics: true, advertising: false, personalization: false
  })));
  await page.route(/google(tagmanager|analytics)\.com/, route => route.abort());
  const guide = "/journal/goat-milk-near-me-pune";
  for (const source of ["/try-fresh-goat-milk-in-pune", "/delivery-areas", "/journal/how-to-buy-fresh-goat-milk-pune"]) {
    await page.goto(source);
    if (source === "/try-fresh-goat-milk-in-pune") await page.getByText("Where can I collect fresh goat milk?", { exact: true }).click();
    await expect(page.locator(`main a[href="${guide}"]`).first()).toBeVisible();
  }

  await page.goto(guide + "?utm_source=fixture&utm_medium=organic&private=discarded");
  const checkout = "/fresh-goat-milk#trial-request";
  const checkoutLinks = page.locator(`main a[href="${checkout}"]`);
  await expect(checkoutLinks).toHaveText([/Try one pack/, /Browse pack options/]);
  const choosePack = page.getByRole("link", { name: "Buy now, 1 litre fresh goat milk", exact: true }).first();
  await choosePack.evaluate(el => el.addEventListener("click", event => event.preventDefault(), { once: true }));
  await choosePack.click();
  const events = await page.evaluate(() => (window.hhbGoogleLayer ?? window.dataLayer).filter(entry => entry[0] === "event").map(entry => Array.from(entry)));
  for (const name of ["internal_link_click", "order_flow_enter"]) {
    expect(events.find(entry => entry[1] === name)[2]).toMatchObject({
      placement: "journal_article_pack_middle", content_group: "journal",
      destination_path: "/fresh-goat-milk",
      page_location: expect.stringContaining("utm_source=fixture&utm_medium=organic")
    });
  }
  expect(JSON.stringify(events)).not.toContain("private=discarded");
  await choosePack.click();
  await expect(page).toHaveURL(/fresh-goat-milk\?pack=1000#trial-request$/);
  await expect(page.getByRole("heading", { name: "Order fresh goat milk" })).toBeAttached();
  await expect(page.getByRole("radio", { name: "1 litre" })).toBeChecked();
});

test("buying landing omits browsing and WhatsApp events while preserving checkout attribution", async ({ page }) => {
  await page.route("**/api/checkout/guest-options", route => route.fulfill({ json: route.request().postDataJSON().pinCode === "411008" ? { enabled: true, deliveryAvailable: true, stockAvailable: true, subtotalPaise: 26500, deliveryFeePaise: 7050 } : { enabled: false, deliveryAvailable: false } }));
  await page.route(/google(tagmanager|analytics)\.com/, route => route.abort());
  await page.route("https://wa.me/**", route => route.fulfill({ body: "WhatsApp handoff" }));
  await page.goto("/try-fresh-goat-milk-in-pune?utm_source=example&utm_campaign=launch&gclid=click_Id-example&email=hidden@example.com&pin=411008");
  await page.getByRole("button", { name: "Customise" }).click();
  await page.getByRole("button", { name: "Reject all" }).click();
  await page.getByRole("radio", { name: "1 litre" }).check();
  expect(await page.evaluate(() => (window.hhbGoogleLayer ?? window.dataLayer).some(entry => entry[0] === "event"))).toBe(false);

  await page.getByRole("button", { name: "Cookie settings" }).click();
  await page.locator("[data-cookie-manager] input[name=analytics]").check();
  await page.getByRole("button", { name: "Save choices" }).click();
  await page.getByRole("radio", { name: "500 ml" }).check();
  await page.locator(".faq-list summary").first().click();
  await page.getByRole("button", { name: "Next product image" }).click();
  await page.getByLabel("Delivery PIN code").fill("411008");
  await expect(page.getByRole("button", { name: "Continue to checkout" })).toBeVisible();
  const attribution = await page.evaluate(() => window.hhbAnalytics.checkoutOrderAttribution());
  expect(attribution.campaign).toEqual({ utm_source: "example", utm_campaign: "launch" });
  const eventsAfterConsent = await page.evaluate(() => window.hhbGoogleLayer.filter(entry => entry[0] === "event").map(entry => [entry[1], entry[2]]));
  expect(eventsAfterConsent).toEqual([["page_view", expect.objectContaining({
    content_group: "buying_landing",
    page_location: expect.stringContaining("utm_source=example&utm_campaign=launch")
  })]]);
  expect(JSON.stringify(eventsAfterConsent)).not.toMatch(/411008|hidden@example.com|click_Id-example/);
  const events = [];
  await page.exposeFunction("captureBuyingEvent", event => events.push(event));
  await page.evaluate(() => {
    const send = window.gtag;
    window.gtag = (...args) => {
      if (args[0] === "event") window.captureBuyingEvent(args[1]);
      send(...args);
    };
  });
  await page.getByLabel("Delivery PIN code").fill("411038");
  await page.getByRole("button", { name: "Ask on WhatsApp" }).click();
  await expect(page).toHaveURL(/^https:\/\/wa\.me\//);
  expect(events).toEqual([]);
});

test("subscription selection and business enquiries emit distinct events without contact details", async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem("hhb_consent_v2", JSON.stringify({ analytics: true, advertising: false, personalization: false }));
    window.open = () => null;
  });
  await page.route(/google(tagmanager|analytics)\.com/, route => route.abort());
  await page.goto("/goat-milk-subscription");
  const plan = page.locator("[data-subscription-plan]").first();
  await plan.evaluate(link => link.addEventListener("click", event => event.preventDefault(), { once: true }));
  await plan.click();
  expect(await page.evaluate(() => (window.hhbGoogleLayer ?? window.dataLayer).find(entry => entry[1] === "subscription_plan_selected")[2])).toMatchObject({
    pack_size: "500 ml", subscription_frequency: "daily", placement: "subscription_plan"
  });

  expect(await page.evaluate(() => (window.hhbGoogleLayer ?? window.dataLayer).some(entry => ["contact_intent", "subscription_enquiry_handoff"].includes(entry[1])))).toBe(false);

  await page.goto("/for-chefs-and-retailers");
  await page.locator("#business-contact").fill("Private Customer");
  await page.locator("#business-phone").fill("9876543210");
  await page.locator("#business-email").fill("private@example.com");
  await page.locator("#business-location").fill("411008");
  await page.locator("#business-message").fill("Private order notes");
  await page.locator("#business-type").selectOption({ label: "Retail enquiry" });
  await page.locator("#business-product").selectOption({ label: "Fresh Goat Milk" });
  await page.locator("#business-method").selectOption("email");
  await page.getByRole("button", { name: "Prepare business enquiry" }).click();
  const events = await page.evaluate(() => (window.hhbGoogleLayer ?? window.dataLayer).filter(entry => entry[0] === "event").map(entry => Array.from(entry)));
  expect(events.find(entry => entry[1] === "business_enquiry_handoff")[2]).toMatchObject({
    contact_method: "email", content_group: "business", placement: "business_enquiry"
  });
  expect(JSON.stringify(events)).not.toMatch(/Private Customer|9876543210|private@example.com|411008|Private order notes/);
});

test("one bottom cookie banner opens inline preferences and saves choices", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 700 });
  await page.route(/google(tagmanager|analytics)\.com/, (route) => route.abort());
  await page.goto("/try-fresh-goat-milk-in-pune");
  const banner = page.locator("[data-cookie-banner]");
  const manager = page.locator("[data-cookie-manager]");
  const customise = banner.getByRole("button", { name: "Customise", exact: true });
  const footerSettings = page.getByRole("button", { name: "Cookie settings", exact: true });
  await expect(banner).toHaveCount(1);
  await expect(banner).toBeVisible();
  await expect(banner.getByRole("button")).toHaveText(["Accept All", "Customise"]);
  await expect(banner).toHaveCSS("position", "static");
  const button = page.getByRole("button", { name: "Check delivery PIN code" });
  await button.scrollIntoViewIfNeeded();
  const buttonBox = await button.boundingBox();
  const bannerBox = await banner.boundingBox();
  expect(buttonBox.y + buttonBox.height).toBeLessThan(bannerBox.y);
  expect(bannerBox.height).toBeLessThan(125);
  await customise.click();
  await expect(manager).toBeVisible();
  await expect(banner.locator(".cookie-choice")).toHaveCount(4);
  await expect(manager.getByRole("heading", { name: "Cookie settings" })).toBeFocused();
  await expect(banner).toHaveCSS("position", "static");
  await page.keyboard.press("Escape");
  await expect(customise).toBeFocused();
  await customise.click();
  await banner.getByRole("button", { name: "Reject all" }).click();
  await expect(banner).toBeHidden();
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem("hhb_consent_v2")))).toEqual({ analytics: false, advertising: false, personalization: false });
  await footerSettings.click();
  await expect(banner).toHaveCSS("position", "static");
  await page.getByLabel("Analytics").check();
  await banner.getByRole("button", { name: "Save choices" }).click();
  await expect(footerSettings).toBeFocused();
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem("hhb_consent_v2")))).toEqual({ analytics: true, advertising: false, personalization: false });

  await page.evaluate(() => localStorage.removeItem("hhb_consent_v2"));
  await page.reload();
  await banner.getByRole("button", { name: "Accept All" }).click();
  await expect(banner).toBeHidden();
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem("hhb_consent_v2")))).toEqual({ analytics: true, advertising: true, personalization: true });
});

test("the buying page aligns native section links and skips the animation bundle", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.route(/google(tagmanager|analytics)\.com/, (route) => route.abort());
  await page.addInitScript(() => localStorage.setItem("hhb_consent_v2", '{"analytics":false,"advertising":false,"personalization":false}'));
  await page.goto("/try-fresh-goat-milk-in-pune");
  const root = page.locator("html");
  const offset = target => page.evaluate(id => {
    const element = document.getElementById(id);
    return Math.abs(element.getBoundingClientRect().top - parseFloat(getComputedStyle(document.documentElement).scrollPaddingTop));
  }, target);
  await expect(root).not.toHaveClass(/\blenis\b/);
  await expect(page.locator("body")).toHaveAttribute("data-native-scroll", "");
  await expect(root).toHaveCSS("scroll-behavior", "smooth");
  await page.keyboard.press("Tab");
  const skip = page.getByRole("link", { name: "Skip to content" });
  await expect(skip).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/#main$/);
  await expect(page.locator("#main")).toBeFocused();
  await page.evaluate(() => history.back());
  await expect(page).not.toHaveURL(/#main$/);
  await expect.poll(() => page.evaluate(() => scrollY)).toBeLessThan(2);
  await page.getByRole("link", { name: "Choose your pack" }).click();
  await expect.poll(() => offset("trial-request")).toBeLessThan(2);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await expect(root).toHaveCSS("scroll-behavior", "auto");
});

test("mobile menu supports keyboard, Escape and focus return", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  const toggle = page.locator(".nav-toggle");
  const nav = page.locator("#site-nav");
  await expect(toggle).toHaveAccessibleName("Open menu");
  await expect(nav).toBeHidden();
  await toggle.focus();
  await page.keyboard.press("Enter");
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await expect(toggle).toHaveAccessibleName("Close menu");
  await expect(nav.locator("a").first()).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(toggle).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(nav.locator("a").last()).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(toggle).toHaveAccessibleName("Open menu");
  await expect(toggle).toBeFocused();
  await expect(nav).toBeHidden();

  await page.setViewportSize({ width: 950, height: 800 });
  await toggle.click();
  await expect(page.locator("body")).toHaveClass(/menu-open/);
  await page.setViewportSize({ width: 1000, height: 800 });
  await expect(toggle).toBeHidden();
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(nav).toBeVisible();
  await expect(page.locator("body")).not.toHaveClass(/menu-open/);
});

test("all required viewports avoid horizontal overflow and browser errors", async ({ page }) => {
  await page.route("**/api/checkout/stock", route => route.fulfill({ json: { stock: null } }));
  const errors = []; page.on("console", (message) => { if (message.type() === "error") errors.push(message.text()); }); page.on("pageerror", (error) => errors.push(error.message));
  for (const [width,height] of viewports) { await page.setViewportSize({width,height}); for (const route of canonicalRoutes) { await page.goto(route); const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth); expect(overflow, `${route} at ${width}x${height}`).toBeLessThanOrEqual(1); } }
  expect(errors).toEqual([]);
});

test("visible images load, meaningful alt text is present and LCP images are eager", async ({ page }) => {
  for (const route of canonicalRoutes) {
    await page.goto(route);
    const images = page.locator("img:visible");
    for (const image of await images.all()) {
      await image.scrollIntoViewIfNeeded();
      await expect.poll(() => image.evaluate(img => img.naturalWidth), { message: route }).toBeGreaterThan(0);
      expect(await image.getAttribute("alt")).not.toBeNull();
    }
    const priority = page.locator("img[fetchpriority='high']");
    if (await priority.count()) await expect(priority.first()).not.toHaveAttribute("loading", "lazy");
  }
});

test("pages have no serious or critical accessibility violations", async ({ page }) => {
  for (const route of canonicalRoutes) { await page.goto(route); const results = await new AxeBuilder({ page }).analyze(); const blocking = results.violations.filter((item) => ["serious","critical"].includes(item.impact)); expect(blocking, route).toEqual([]); }
});

test("site remains readable without JavaScript and 404 is noindex", async ({ browser }) => {
  const context = await browser.newContext({ javaScriptEnabled: false }); const page = await context.newPage(); await page.goto("/"); await expect(page.locator("h1")).toBeVisible(); await expect(page.locator("main")).toContainText("Fresh goat milk and paneer"); await page.goto("/404"); await expect(page.locator("h1")).toContainText("could not find"); await expect(page.locator("meta[name='robots']")).toHaveAttribute("content", "noindex, follow");
  await page.goto("/try-fresh-goat-milk-in-pune");
  const fallback = page.getByRole("main").getByRole("link", { name: "Ask on WhatsApp" });
  await expect(fallback).toBeVisible();
  const message = new URL(await fallback.getAttribute("href")).searchParams.get("text");
  expect(message).toContain("Pack: ____ × 1");
  expect(message).toContain("Listed price: 500 ml for ₹265 or 1 litre for ₹400");
  expect(message).toContain("Delivery PIN: ____");
  await context.close();
});


test("Fresh Goat Milk navigation bypasses the retired cached redirect on desktop and mobile", async ({ page }) => {
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/try-fresh-goat-milk-in-pune");
    if (width === 390) await page.getByRole("button", { name: "Open menu" }).click();
    const link = page.locator("header").getByRole("link", { name: "Fresh Goat Milk", exact: true });
    await expect(link).toHaveAttribute("href", "/fresh-goat-milk?ref=header");
    await expect(link).not.toHaveAttribute("aria-current", "page");
    await link.click();
    await expect(page).toHaveURL(/\/fresh-goat-milk\?ref=header$/);
    await expect(page.locator("[data-order-mode]")).toHaveAttribute("data-order-mode", "whatsapp");
    await expect(page.locator("link[rel=canonical]")).toHaveAttribute("href", "https://hellohoneybunny.com/fresh-goat-milk");
  }
});
