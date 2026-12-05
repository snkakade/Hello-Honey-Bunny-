# GA4 measurement

The production Google Analytics property is `553590749`. The web stream is **Hello Honey Bunny Website**, measurement ID `G-FG3ZSPHSCJ`. Reports include the noindex buying landing page because its search indexing preference has no effect on the analytics tag.

## Key events

| Event | Trigger |
| --- | --- |
| `order_enquiry_handoff` | Valid one-off request continues to WhatsApp on the buying landing page or batch builder |
| `subscription_enquiry_handoff` | Subscription checkout continues to WhatsApp, or a specific size and frequency plan is chosen on the subscription page |
| `business_enquiry_handoff` | Valid business enquiry continues to WhatsApp or email |
| `contact_intent` | Direct WhatsApp, phone or email link clicked across the site, excluding specific subscription plan links already counted as subscription intent |

Each is configured in GA4 to count once per session, with no default monetary value. These events measure enquiry intent. Captured Live Razorpay one-off payments and first paid subscription cycles send the standard GA4 `purchase` event after provider verification and with Analytics consent. When `GA4_MEASUREMENT_ID` and `GA4_MEASUREMENT_PROTOCOL_SECRET` are configured as server bindings, the server sends purchases for consented checkouts with a Google client ID. Webhooks and checkout recovery retry using the same transaction ID. For consented checkouts without server attribution, the browser can record a purchase from verification or checkout status. Subscription renewals are excluded from acquisition revenue. Checkout starts, payment attempts and WhatsApp enquiries measure intent. The existing `batch_request_handoff` and `form_submit` remain available for historical comparisons.

## Behaviour events

| Area | Events | Useful dimensions |
| --- | --- | --- |
| Acquisition and navigation | `page_view`, `cta_click`, `whatsapp_click`, `phone_click`, `email_click`, `outbound_click`, `internal_link_click`, `order_flow_enter` | Landing page, session source/medium, campaign, device category, content group, CTA placement and name, destination page |
| Content engagement | `scroll_depth`, `section_view`, `engaged_view`, `faq_open`, `product_detail_open`, `gallery_image_view` | 25/50/75/90/100% scroll, section, visible time in seconds at 10/30/60/120, topic and gallery image |
| Order progression | `form_start`, `pack_selected`, `request_item_change`, `subscription_plan_selected`, `delivery_check_result`, `delivery_quote_result`, `form_validation_error` | Placement, pack size, subscription frequency, coverage result, quote result, error type |

GA4 has event-scoped custom dimensions for `subscription_frequency`, `service_area_context`, `quote_result`, `gallery_image` and `content_topic`. These complement the existing placement, pack size, scroll, section and contact method dimensions. Use the built-in Content group dimension to distinguish `buying_landing`, `batch_checkout`, `subscription`, `business`, `home`, `catalog`, `product`, `delivery`, `journal` and `information`.

## Reporting

- **Buying landing funnel:** Filter Explorations to Content group `buying_landing`. Use `checkout_eligibility` → `begin_checkout` → `add_shipping_info` → `checkout_payment_open` → `purchase`. The `add_payment_info` event records the confirmed Razorpay method when the browser verifies a captured payment. Use `checkout_fulfilment_select` for choice and `checkout_outcome` for fixed stages and results, including a closed payment window, failure or verification error.
- **India and Maharashtra:** Add Country and Region filters to the buying funnel or comparison, with Country equal to India and Region equal to Maharashtra. Use the standard City, Device category, Session source/medium and Campaign dimensions for breakdowns. These are GA4 visitor geography dimensions. Checkout serviceability measures the delivery area independently.
- **Sitewide:** Use Landing page and Traffic acquisition to see which campaigns and entry pages lead to enquiry handoffs and direct contact clicks. Use Pages and screens with Content group to compare engagement. Use Path exploration to see how visitors reach the batch builder and subscription page. Use `internal_link_click` with Destination page to compare navigation paths, and `order_flow_enter` for clicks into an ordering page. Report direct contact intent separately from prepared order, subscription and business enquiries.
- **Product questions:** Use a Free form exploration with Event name and Content topic or Gallery image to identify which explanations people open. New custom dimensions may take time to become available for reporting.

## Data safeguards

The website sends custom events only after Analytics consent. It sends a curated set of URL campaign parameters, includes Ads click IDs only with Advertising consent, strips arbitrary query strings and limits referrer detail. It sends fixed coverage and quote outcomes rather than PIN codes, and never includes enquiry text, names, addresses, email addresses, telephone numbers or raw WhatsApp URLs. The Google web stream uses the site’s consent-aware versions of scrolls, outbound clicks, form interactions and download clicks. Automatic site search is off because the website has no search field. Page and video measurement remain enabled at the stream level. The website disables the automatic configuration page view and sends one consented page view per document.

## Checkout reconciliation schedule

The Cloudflare Worker in `scripts/checkout-maintenance` calls the private maintenance endpoint every five minutes. Configure `CHECKOUT_MAINTENANCE_TOKEN` on the Worker and the SHA-256 hex digest of that token as the Pages `CHECKOUT_MAINTENANCE_TOKEN_HASH` binding. Apply commerce migrations `0006_checkout_recovery.sql` and `0007_subscription_delivery_measurement.sql` before releasing the Pages functions. The maintenance endpoint reconciles expired unpaid stock holds and retries verified purchase delivery. An order captured after its hold was released must reacquire stock before fulfilment confirmation. Orders that cannot reacquire stock appear as captured and requested in staff reconciliation.

## Buying page performance

The consented buying page sends `web_vital` with `metric_name` (LCP, CLS, INP), `metric_value` and `metric_rating`. LCP and INP are in milliseconds. CLS is unitless. Use these events for performance reporting and segment by device category and campaign. Register the metric and event-scoped dimensions in GA4 if they are needed in Explorations. Use `checkout_form_ready` and its `duration_ms` parameter to measure the time from opening checkout until the form becomes usable. Keep these events outside bidding goals.

The Google tag is requested after Analytics or Advertising consent. Behaviour and performance events require Analytics consent. Captured purchases use the existing checkout transaction ID and GA4 client and session IDs when available. Check a live captured payment against Razorpay and GA4 before using purchase-based bidding.
