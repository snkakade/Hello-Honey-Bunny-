// Keep campaign attribution while dropping form parameters and cross-site paths.
const campaignKeys = ["utm_source", "utm_medium", "utm_campaign", "utm_id", "utm_content", "utm_term", "gclid", "gbraid", "wbraid"];
const campaignValue = /^[a-z0-9 _+.~-]{1,100}$/i;

export function analyticsContext(location, referrer, includeAdClick = false) {
  const page = new URL(location);
  const cleanLocation = new URL(page.pathname, page.origin);
  for (const key of campaignKeys) {
    const value = page.searchParams.get(key);
    if (!value) continue;
    if (key.startsWith("utm_")) {
      if (!campaignValue.test(value) || /(?:\d[ .+~-]*){7,}/.test(value)) continue;
    } else if (!includeAdClick || !/^[a-z0-9_-]{1,256}$/i.test(value)) continue;
    cleanLocation.searchParams.set(key, value);
  }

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
