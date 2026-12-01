# Checkout readiness

The Astro site is static. The live order flow prepares a WhatsApp enquiry for either a one-off pack or a four-week plan. The team confirms stock, fulfilment and the final amount. No browser payment SDK, live payment endpoint or payment-detail field is present.

## Subscription pricing

Subscription milk costs ₹230 per 500 ml delivery or ₹320 per 1 litre delivery, plus ₹15 per drop. Daily and alternate-day plans cover 28 and 14 planned deliveries each four-week cycle. Savings compare the milk portion against the same number of one-off packs before delivery.

| Pack and frequency | Four-week total | Live Razorpay plan |
| --- | ---: | --- |
| 500 ml daily | ₹6,860 | `plan_U6hppXK3kMniHp` |
| 500 ml alternate days | ₹3,430 | `plan_U6hqG9sXjZSpqD` |
| 1 litre daily | ₹9,380 | `plan_U6hqYF5MKVWT8M` |
| 1 litre alternate days | ₹4,690 | `plan_U6hqy8xCHqk783` |

## One-off delivery estimate

Set `GOOGLE_ROUTES_API_KEY` and `DELIVERY_ORIGIN_PLACE_ID` as server-side Cloudflare Pages bindings, using the place ID for the origin supplied by the dairy. Enable the Google Routes API and restrict the key to it. Set an API quota before enabling the public estimator.

The endpoint uses a two-wheeler route to the PIN code area. The estimate uses ₹48 for the first kilometre and ₹15 per additional kilometre, prorated by distance. The ₹48 base covers up to 25 minutes of order time. Confirm the full address and final fare on WhatsApp before accepting payment. If the route service is unavailable, WhatsApp still works.

## Razorpay handoff

1. Add an approved server runtime and durable order storage when moving beyond the static site. The server loads an authorized customer's confirmed order and uses its stored total, currency and receipt. A PIN match, enquiry, browser subtotal or one-off comparison cannot authorize payment.
2. Use `src/server/checkout.ts` to prepare a Razorpay Orders payload with the confirmed INR total in paise. Keep approval and provider credentials server-side. Persist the mapping to the Razorpay order ID and serialize order creation by receipt so retries reuse the same provider order. Reconcile ambiguous provider timeouts before retrying.
3. After explicit approval, open Razorpay hosted Checkout with the returned order ID and public key. The site itself does not collect card details, UPI PINs or OTPs. Treat each approved four-week charge as a separate order unless a recurring mandate integration is separately approved.
4. Verify the checkout signature against the server-stored order ID and process verified webhooks idempotently. Confirm the amount, currency and captured status before recording payment. Keep the WhatsApp flow available when checkout is disabled.

[Razorpay Standard Checkout integration](https://razorpay.com/docs/payments/payment-gateway/web-integration/standard/integration-steps/)

## Payment marks

The buying page displays the methods the dairy confirmed it accepts through Razorpay. The original color artwork is served locally with its proportions and clear space preserved. The UPI mark identifies an accepted method on the buying page. Transaction processing takes place through the dairy's existing Razorpay workflow.

The displayed assets come from the supplied Visa and Mastercard SVGs, the normal-color UPI artwork, and the supplied RuPay image.

[NPCI UPI guidelines](https://www.npci.org.in/uploads/BHIM_UPI_Brand_guideline_November_2026_075e44f4af.pdf) · [Visa Brand Center](https://corporate.visa.com/en/about-visa/brand.html) · [Mastercard acceptance and artwork rules](https://www.mastercard.com/brandcenter/us/en/faq.html) · [NPCI RuPay guidelines](https://www.npci.org.in/PDF/npci/digital-press-kit/RuPay-Brand-Guidelines.pdf)
