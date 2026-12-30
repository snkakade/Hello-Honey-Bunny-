# Conversion Plan

## Bidding goals

| Campaign | Primary goal | Secondary signals |
| --- | --- | --- |
| Fresh Goat Milk and Delivery Near Me when they use the online buying page | GA4 `purchase` for captured one-off orders and the first paid subscription cycle | Checkout start, fulfilment selection, Razorpay open, confirmed WhatsApp enquiry |
| Goat Milk Paneer | Validated paneer enquiry while paneer orders use WhatsApp | Generic contact clicks |
| B2B Dairy Supply | `business_enquiry_handoff` | Generic contact clicks |

Import the GA4 `purchase` key event once. Check for an existing Google Ads purchase action before importing and use one primary purchase source per campaign. Use a campaign-specific Sales goal for the milk checkout. Keep existing enquiries in reporting. First paid subscription cycles and one-off purchases both use `purchase` and carry `form_type`. Mandate authorizations and subscription renewals stay outside acquisition bidding.

## Release checks

- Verify a single consented verified purchase in DebugView and the corresponding Google Ads conversion diagnostics. Compare paid order counts to Razorpay, allowing for consent and reporting lag.
- Check that Razorpay modal opens, cancelled attempts and WhatsApp handoffs never increment the primary milk purchase conversion.
- Confirm the ad destination offers eligible online checkout and uses presence-only targeting for the supported Pune and nearby PCMC service area.
- Send only order amount, currency, fulfilment method, pack, plan frequency and pseudonymous measurement identifiers. Never send contact information, postal codes or address details.
- Keep draft campaigns paused during import and verify the live goal before changing bidding.
