# Commerce integration review

The implementation branch starts at `12da20d59fbeb7b89b90a813413f31d8d0150b5d`, the last successful Cloudflare Pages commit verified before this work. GitHub's default branch is `hhb-revamped-june2026`. The Cloudflare site changes under review are based on `codex/local-seo-marketing-rebuild`. Keep this branch in review. Do not promote the preview.

The baseline build passed with 21 pages. Existing organic routes, canonical tags, robots directives, sitemap and structured data remain in place. The new checkout is noindex and absent from the sitemap. The paid buying page also hosts one-off Razorpay checkout in the same order card. WhatsApp ordering remains available. The existing paid landing page stays noindex.

## Noindex buying page

The order card continues to show the pack subtotal and adds the fee when Checkout Export returns an approved PIN rate. The optional Razorpay panel appears for a one-off pack only when the backend reports readiness and the selected PIN has a delivery quote.

The customer enters their privately issued access code to request an authoritative pack, delivery and total breakdown. They share the quote reference on WhatsApp, then use Check confirmation. They can return later with the same pack, PIN, access code and reference while the quote is valid. After the staff approval reserves stock and a run, the Pay with Razorpay button opens hosted checkout for the approved total. The page verifies payment server-side before showing confirmation. WhatsApp remains available for unquoted PINs and subscription enquiries.

The readiness check requires checkout to be enabled, the D1 and admin bindings to be present, matching Razorpay credentials and a webhook secret to be set, and an approved delivery-rate row to exist. It does not itself prove a real provider transaction or webhook has succeeded. Keep the flags off in Live until the isolated Test walkthrough and the launch checks below pass.

## Live data readback

- The private pricing workbook returned ₹265 and ₹365 one-off pack prices. Four-week totals were ₹6,860, ₹3,430, ₹9,380 and ₹4,690.
- Checkout Export returned 59 approved rates. All 118 PIN and pack combinations passed the server pricing calculation. For PIN 411008 the ₹48 fee gives totals of ₹313 for 500 ml and ₹413 for 1 litre. PINs without an approved fee stay on WhatsApp.
- The operations workbook's six routes assign two delivery days per week. Daily and alternate-day eligibility require dedicated fulfilment approval. The four legacy SUB codes are drafts and are excluded from the backend plan allowlist.
- The four Live Razorpay plan IDs previously created in the dashboard are listed in [checkout readiness](checkout-readiness.md). Do not create duplicates. Test IDs are separate.

## Runtime and credentials

1. Create a separate Cloudflare D1 database for each environment. Apply `migrations/0001_commerce.sql` and bind it as `COMMERCE_DB`. Never reuse the Test database for Live.
2. Bind a Cloudflare rate limiter as `COMMERCE_LIMITER` where supported. With D1 alone, the API uses a 30-request-per-minute counter keyed to the hashed Cloudflare client IP. The expiry maintenance call also purges old counters. Configure edge limits on public pricing and webhook routes for defence in depth.
3. Enable Sheets API in the appropriate Google Cloud project. Share the pricing workbook with a dedicated viewer service account and share a restricted operations copy with a separate editor service account for preview testing. Use the production operations workbook only after migration approval.
4. Enter service-account and Razorpay credentials as Cloudflare secrets using the names in `.env.example`. Keep the workbooks private. The browser uses the Razorpay Key ID only when opening hosted checkout.
5. Set an admin token hash for the protected API. Generate random bearer codes of at least 32 bytes and store SHA-256 hashes. Provision one code for each customer after staff independently verify contact. Deliver codes privately, rotate on exposure, and clear the customer hash to revoke access. Customer history and requests use the scoped APIs. Staff authentication and provisioning are manual in this review branch.
6. Leave `CHECKOUT_ENABLED`, `SUBSCRIPTIONS_ENABLED` and `SHEETS_SYNC_ENABLED` false by default. Approve a separate preview configuration before enabling Test flows.

[Cloudflare D1 binding](https://developers.cloudflare.com/d1/worker-api/d1-database/) · [Google service accounts](https://developers.google.com/identity/protocols/oauth2/service-account)

## Sheets migration and staff workflows

1. Take a private backup. Review the columns, validation rules and historical rows in Products & Plans, Subscriptions and Orders. Preserve formulas and historical rows. Archive the four old Draft plan rows with their original codes and mark them retired in a field approved for that workbook. Keep validation lists used for new records limited to the four current HHB plan codes.
2. Populate the separate plan registry with the Test or Live Razorpay IDs appropriate to the environment. Keep active flags off until provider price, 4-week interval, terms, capacity and serviceability are verified.
3. Create restricted managed tabs for Web Customers, Web Orders, Order Items, Web Subscriptions, Web Payments, Web Subscription Cycles, and Web Delivery Runs. Use the SELECT column order in `src/server/commerce/sync.ts` as the header order. Store monetary columns in INR. Keep these tabs in row order and use filters or separate views for sorting. Sync uses stable allocated row indexes and RAW cell writes so it does not touch existing tabs or execute pasted formulas.
4. Enable operations sync after testing on the private copy. Trigger the authenticated `POST /api/admin/sync-operations` endpoint from the approved scheduler or staff workflow. Jobs record claims, retries and backoff. D1 remains authoritative for captured payments and entitlements during Sheets outages.
5. For one-offs, staff confirm a customer's exact address, link it to the appropriate corridor, load available inventory batches and a capacity-controlled run, and approve the quote with its reference, address ID, run ID and one batch per quoted line. The D1 batch reserves stock and capacity together.
6. Account endpoints show authenticated order and subscription history and allow pause or cancellation requests for staff review. Staff must schedule the exact date and handle policy exceptions. Internal subscription entitlements do not enter a driver manifest until assigned to a confirmed run.

The preview does not change the live Sheets, onboard a production identity provider, or schedule background synchronization. Existing operational projections remain separate until the migration is reviewed.

## Razorpay setup and reconciliation

- Inspect Test and Live KYC, settlements, capture, notifications, eligible methods, security and policies in the dashboard with the account owner. Record actual fees, taxes and mandate limits. The previous dashboard visit verified Live UPI, cards, recurring cards and UPI AutoPay.
- Run `node scripts/razorpay-test-plans.mjs` to preview plan amounts. Execute `--create-test` only with approved Test credentials and approval for this execution. Run once at a time. Recheck the dashboard after an ambiguous timeout.
- Configure separate webhook deployments for Test and Live, each using its own matching key and webhook secret. Use `/api/webhooks/razorpay`. Start with payment authorized, captured, failed, order paid, applicable subscription lifecycle events, and refund processed or failed. Confirm provider payloads and paid invoice billing periods in Test.
- For an order stuck in PROCESSING, check Razorpay using the immutable local order ID as the receipt. Reconcile the known provider order in storage before any retry. Do not create a second order merely because the first call timed out.
- Review `GET /api/admin/reconciliation` for pending and unreconciled records. Match provider IDs, INR amount, status, refund and settlement reference. Treat authorized or mandate-authenticated records as unfunded. One captured recurring charge can create one 28-day cycle only. Planned fulfilment is distinct from captured funds.
- Release stranded reservations through a reviewed operational procedure after checking for a late payment. The protected expired-quote endpoint releases quotes without a provider order. Staff still reconcile orders with possible late payments before releasing their capacity. Dispute and settlement reconciliation and production mandate creation remain launch work.

[Razorpay webhook validation](https://razorpay.com/docs/webhooks/validate-test) · [Razorpay subscription integration](https://razorpay.com/docs/payments/subscriptions/integration-guide/)

## Deployment and rollback

1. Run the build, all site and commerce tests, and a Cloudflare preview with isolated Test bindings. Verify no secrets, private dispatch data or customer PII appear in public assets or analytics.
2. Test provider creation and verification, capacity conflicts, different event orders, partial refunds, failed renewals and retry exhaustion. Confirm admin access, Checkout CSP and the full customer journey on mobile and desktop.
3. Verify approved fees exist, exact addresses and production capacity can support the plans, mandate duration is approved, and tax, delivery, refund, cancellation and privacy policies are approved. Do not enable live collection while any remain open.
4. Roll back by disabling payment flags first and restoring the previous site deployment. Keep D1 and webhooks running for already issued orders while staff reconcile payments. Do not drop paid records or re-run a destructive migration in a rollback.

## Open approvals and checks

- Razorpay Test credentials, webhook binding and permission to execute the Test plan script.
- Separate Google Cloud service accounts and workbook sharing for the deployed runtime.
- Approval of actual PIN fees, dedicated daily and alternate-day route capacity, mandate duration, recurring payment behavior and customer-facing policies.
- Production identity and staff workflow, live subscription provisioning, settlement and dispute automation, and background job infrastructure.
- Live one-off payment and recurring payment runs, operations Sheets writeback, and deployment promotion.
