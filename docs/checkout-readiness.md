# Checkout readiness

The Astro site is static. The live order flow prepares a WhatsApp enquiry for either a one-off pack or a four-week plan. The team confirms stock, fulfilment and the final amount. No browser payment SDK, live payment endpoint or payment-detail field is present.

## Subscription pricing

Record approved four-week prices in paise in `src/data/trial.ts` by pack size and schedule. Daily and alternate-day comparisons use 28 and 14 deliveries respectively. A comparison uses the listed one-off price of the same pack and excludes delivery. A price comparison is unavailable for the 250 ml pack until its one-off price is known. Display savings only when the approved cycle price is lower than the applicable one-off comparison.

## Razorpay handoff

1. Add an approved server runtime and durable order storage when moving beyond the static site. The server loads an authorized customer's confirmed order and uses its stored total, currency and receipt. A PIN match, enquiry, browser subtotal or one-off comparison cannot authorize payment.
2. Use `src/server/checkout.ts` to prepare a Razorpay Orders payload with the confirmed INR total in paise. Keep approval and provider credentials server-side. Persist the mapping to the Razorpay order ID and serialize order creation by receipt so retries reuse the same provider order. Reconcile ambiguous provider timeouts before retrying.
3. After explicit approval, open Razorpay hosted Checkout with the returned order ID and public key. The site itself does not collect card details, UPI PINs or OTPs. Treat each approved four-week charge as a separate order unless a recurring mandate integration is separately approved.
4. Verify the checkout signature against the server-stored order ID and process verified webhooks idempotently. Confirm the amount, currency and captured status before recording payment. Keep the WhatsApp flow available when checkout is disabled.

[Razorpay Standard Checkout integration](https://razorpay.com/docs/payments/payment-gateway/web-integration/standard/integration-steps/)

## Payment marks

The page labels UPI and cards as planned. Publish the official acceptance marks after merchant acceptance for each method and brand-use requirements are confirmed. Download the original color assets, preserve their proportions and clear space, and use the non-transactional UPI acceptance mark for an informational panel.

[NPCI UPI guidelines](https://www.npci.org.in/uploads/BHIM_UPI_Brand_guideline_November_2026_075e44f4af.pdf) · [Visa Brand Center](https://corporate.visa.com/en/about-visa/brand.html) · [Mastercard acceptance and artwork rules](https://www.mastercard.com/brandcenter/us/en/faq.html) · [NPCI RuPay guidelines](https://www.npci.org.in/PDF/npci/digital-press-kit/RuPay-Brand-Guidelines.pdf)
