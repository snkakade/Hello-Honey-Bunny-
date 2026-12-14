// Keep campaign attribution while dropping form parameters and cross-site paths.
export const utmKeys = ["utm_source", "utm_medium", "utm_campaign", "utm_id", "utm_content", "utm_term"];
export const adClickKeys = ["gclid", "gbraid", "wbraid", "fbclid"];
export const campaignKeys = [...utmKeys, "placement", ...adClickKeys];
const campaignValue = /^[a-z0-9 _+.~-]{1,100}$/i;

export function campaignParameters(params, includeAdClick = false, includeCampaign = true) {
  const values = new URLSearchParams();
  for (const key of campaignKeys) {
    const value = params.get(key);
    if (!value) continue;
    if (key.startsWith("utm_") || key === "placement") {
      if (!includeCampaign || !campaignValue.test(value) || /(?:\d[ .+~-]*){7,}/.test(value)) continue;
    } else if (!includeAdClick || !/^[a-z0-9_-]{1,256}$/i.test(value) || !/[a-z]/i.test(value)) continue;
    values.set(key, value);
  }
  return values;
}

export function analyticsContext(location, referrer, includeAdClick = false) {
  const page = new URL(location);
  const cleanLocation = new URL(page.pathname, page.origin);
  cleanLocation.search = campaignParameters(page.searchParams, includeAdClick).toString();

  let cleanReferrer = "";
  if (referrer) {
    try {
      const previous = new URL(referrer);
      if (/^https?:$/.test(previous.protocol)) {
        cleanReferrer = previous.origin === page.origin ? previous.origin + previous.pathname : previous.origin + "/";
      }
    } catch { /* Browsers may omit referrer data. */ }
  }
  return { page_location: cleanLocation.href, page_referrer: cleanReferrer };
}


const checkoutCampaignKey = "hhb_checkout_campaign";
const checkoutCampaignLifetime = 30 * 60 * 1000;

export function checkoutCampaignContext(context, storage, includeAdClick) {
  const page = new URL(context.page_location);
  if (!/\/(try-fresh-goat-milk-in-pune|checkout-success(?:\/(?:delivery|collection))?)\/?$/.test(page.pathname)) return context;

  try {
    if (page.search && /\/try-fresh-goat-milk-in-pune\/?$/.test(page.pathname)) {
      storage.setItem(checkoutCampaignKey, JSON.stringify({ search: page.search, time: Date.now() }));
    } else if (!page.search) {
      const saved = JSON.parse(storage.getItem(checkoutCampaignKey) || "null");
      if (saved && Date.now() - saved.time < checkoutCampaignLifetime) page.search = saved.search;
    }
  } catch { /* Campaign tracking works on the current URL if browser storage is unavailable. */ }

  const clean = analyticsContext(page, context.page_referrer, includeAdClick);
  const params = new URL(clean.page_location).searchParams;
  const campaign = Object.fromEntries(utmKeys.flatMap(key => {
    const value = params.get(key);
    return value ? [[key, value]] : [];
  }));
  const placement = params.get("placement");
  return { ...clean, ...campaign, ...(placement ? { placement, ad_placement: placement } : {}) };
}
