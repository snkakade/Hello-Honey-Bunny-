# Redirect map

Cloudflare Pages reads `public/_redirects`. Rules are permanent and point directly to the final canonical destination.

| Legacy URL | Destination |
| --- | --- |
| `/index.html` | `/` |
| `/about.html` | `/our-farm` |
| `/about` | `/our-farm` |
| `/products.html` | `/products` |
| `/shop.html` | `/request-a-batch` |
| `/shop` | `/request-a-batch` |
| `/gallery.html` | `/our-farm#photos` |
| `/gallery` | `/our-farm#photos` |
| `/faq.html` | `/faqs` |
| `/faq` | `/faqs` |
| `/contact.html` | `/contact` |
| `/fresh-goat-milk/` | `/fresh-goat-milk` |
| `/fresh-goat-milk.html` | `/fresh-goat-milk` |
| `/try-goat-milk` | `/try-fresh-goat-milk-in-pune` |

Path rules preserve query strings under Cloudflare Pages. Host and protocol redirects cannot be expressed safely as path-only Pages `_redirects` rules. Enable Cloudflare **Always Use HTTPS** for the zone and add a Bulk Redirect from `www.hellohoneybunny.com/*` to `https://hellohoneybunny.com/${path}` with query-string preservation. Verify both in a Cloudflare preview because Astro's local static preview does not execute Cloudflare redirect rules.

`/fresh-goat-milk` serves the WhatsApp enquiry page directly. The indexable Ads checkout at `/try-fresh-goat-milk-in-pune` has its own canonical and sitemap entry; organic navigation and article CTAs point to `/fresh-goat-milk`.

The header uses `/fresh-goat-milk?ref=header` to bypass previously cached browser 301 responses from the retired milk-page redirect. The page canonical and sitemap remain the clean `/fresh-goat-milk` URL.
