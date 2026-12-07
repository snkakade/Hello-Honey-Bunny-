import { adClickKeys, analyticsContext, campaignParameters, checkoutCampaignContext } from "./analytics-context";

const analytics = window.hhbAnalytics;
const checkoutEcommerceEvents = new Set(["add_to_cart", "begin_checkout", "add_shipping_info", "add_payment_info", "purchase"]);

if (analytics) {
  const banner = document.querySelector("[data-cookie-banner]");
  const manager = document.querySelector("[data-cookie-manager]");
  const summary = banner.querySelector("[data-consent-summary]");
  const settings = document.querySelector("[data-consent-settings]");
  const preferences = manager.querySelector("form");
  let managerTrigger;
  const orderConsentMount = document.querySelector("[data-order-consent-mount]");
  const compactConsent = matchMedia("(max-width: 739px)");
  const footerConsentMount = banner.parentElement;

  function placeConsent() {
    const inline = compactConsent.matches && orderConsentMount && !banner.hasAttribute("data-footer-preferences");
    const mount = inline ? orderConsentMount : footerConsentMount;
    if (banner.parentElement !== mount) mount.append(banner);
    banner.toggleAttribute("data-order-preferences", !!inline);
  }
  if (orderConsentMount) {
    placeConsent();
    compactConsent.addEventListener("change", placeConsent);
  }
  const startedForms = new WeakSet();
  const viewedSections = new Set();
  const scrollMarks = new Set();
  const safeText = (value = "") => String(value).trim().replace(/\s+/g, " ").replace(/[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}/g, "[email]").replace(/\+?\d[\d\s()-]{7,}\d/g, "[phone]").slice(0, 100);
  const destination = (url) => { try { const parsed = new URL(url, location.origin); return parsed.origin === location.origin ? parsed.pathname : parsed.hostname; } catch { return "unknown"; } };
  const readChoices = () => { try { return JSON.parse(localStorage.getItem(analytics.preferenceKey) || "null"); } catch { return null; } };
  let choices = readChoices();
  let vitalsRequested = false;
  let hasEcommerceContext = false;

  function loadGoogleScript(url, marker) {
    if (document.querySelector(`script[${marker}]`)) return;
    const tag = document.createElement("script");
    tag.async = true;
    tag.src = url;
    tag.setAttribute(marker, "");
    tag.onerror = () => tag.remove();
    document.head.append(tag);
  }

  function startGoogleTags() {
    if (!(choices?.analytics || choices?.advertising)) return;
    const layer = analytics.separateEcommerce ? `&l=${encodeURIComponent(analytics.googleLayerName)}` : "";
    loadGoogleScript(`https://www.googletagmanager.com/gtag/js?id=${encodeURIComponent(analytics.measurementId)}${layer}`, "data-google-tag");
    analytics.startTagManager(choices);
  }
  const canonicalPath = document.querySelector('link[rel="canonical"]')?.getAttribute("href");
  const isMissingPage = canonicalPath && new URL(canonicalPath).pathname === "/404";
  const landingUrl = isMissingPage ? new URL("/404", location.origin) : location.href;
  const landingReferrer = document.referrer;
  const campaignContext = () => {
    const includeAdClick = choices?.advertising === true;
    const base = analyticsContext(landingUrl, landingReferrer, includeAdClick);
    if (choices?.analytics !== true) return base;
    try { return checkoutCampaignContext(base, window.sessionStorage, includeAdClick); }
    catch { return base; }
  };
  const context = () => {
    const campaign = campaignContext();
    // Google Ads uses gclid for attribution. Keep Meta's identifier out of Google's payload.
    const page = new URL(campaign.page_location);
    page.searchParams.delete("fbclid");
    return { ...campaign, page_location: page.href };
  };
  analytics.checkoutAdClicks = () => {
    if (choices?.advertising !== true) return {};
    const { searchParams } = new URL(campaignContext().page_location);
    return Object.fromEntries(adClickKeys.flatMap(key => {
      const value = searchParams.get(key);
      return value ? [[key, value]] : [];
    }));
  };
  analytics.checkoutOrderAttribution = () => {
    const analyticsAllowed = choices?.analytics === true;
    const advertisingAllowed = choices?.advertising === true;
    if (!analyticsAllowed && !advertisingAllowed) return undefined;
    const { searchParams } = new URL(campaignContext().page_location);
    const campaign = Object.fromEntries(campaignParameters(searchParams, advertisingAllowed, analyticsAllowed));
    return { analytics: analyticsAllowed, advertising: advertisingAllowed, campaign };
  };
  const pagePath = isMissingPage ? "/404" : location.pathname.replace(/\/$/, "") || "/";
  const groups = {
    "/": "home",
    "/try-fresh-goat-milk-in-pune": "buying_landing",
    "/checkout-success": "buying_landing",
    "/checkout-success/delivery": "buying_landing",
    "/checkout-success/collection": "buying_landing",
    "/fresh-goat-milk": "product",
    "/goat-milk-paneer": "product",
    "/products": "catalog",
    "/request-a-batch": "batch_checkout",
    "/goat-milk-subscription": "subscription",
    "/delivery-areas": "delivery",
    "/for-chefs-and-retailers": "business"
  };
  const pageGroup = groups[pagePath.replace(/^\/Hello-Honey-Bunny-/, "") || "/"] || (pagePath.startsWith("/journal") ? "journal" : "information");
  window.gtag("config", analytics.measurementId, {
    ...context(), send_page_view: false, allow_google_signals: true,
    allow_ad_personalization_signals: choices?.personalization === true
  });

  const track = (name, parameters = {}) => {
    if (choices?.analytics !== true || typeof window.gtag !== "function") return false;
    const clean = Object.fromEntries(Object.entries(parameters).filter(([, value]) => value !== undefined && value !== null && value !== ""));
    // In checkout, placement refers to the ad. Keep the position of the site element separately.
    if (pageGroup === "buying_landing" && Object.hasOwn(clean, "placement")) {
      clean.element_placement = clean.placement;
      delete clean.placement;
    }
    const event = { ...clean, ...context(), page_path: pagePath, content_group: pageGroup };
    if (analytics.separateEcommerce) {
      const { send_to, event_callback, ...tagData } = event;
      if (checkoutEcommerceEvents.has(name)) {
        const { value, currency, items, coupon, shipping_tier, payment_type, shipping, transaction_id, ...details } = tagData;
        const ecommerce = Object.fromEntries(Object.entries({
          value, currency, items, coupon, shipping_tier, payment_type, shipping, transaction_id
        }).filter(([, field]) => field !== undefined));
        const clickIds = name === "purchase" ? analytics.checkoutAdClicks() : {};
        window.dataLayer.push({ ecommerce: null, ad_click_ids: null });
        window.dataLayer.push({ ...details, event: name, ga4_delivery: "site", ecommerce,
          ...(Object.keys(clickIds).length ? { ad_click_ids: clickIds } : {}) });
        hasEcommerceContext = true;
      } else {
        window.dataLayer.push({ ...tagData, event: name, ga4_delivery: "site",
          ...(hasEcommerceContext ? { ecommerce: null, ad_click_ids: null } : {}) });
        hasEcommerceContext = false;
      }
    }
    window.gtag("event", name, { ...event,
      ...(checkoutEcommerceEvents.has(name) ? { send_to: analytics.measurementId } : {}) });
    return true;
  };
  window.hhbTrack = track;
  window.hhbTrackConfirmedLead = (parameters = {}) => track("generate_lead", parameters);
  function applyChoices(preferences, source) {
    const normalized = { analytics: !!preferences.analytics, advertising: !!preferences.advertising, personalization: !!preferences.personalization };
    try { localStorage.setItem(analytics.preferenceKey, JSON.stringify(normalized)); } catch { /* Applies for this page even without persistence. */ }
    analytics.consent("update", {
      analytics_storage: normalized.analytics ? "granted" : "denied", ad_storage: normalized.advertising ? "granted" : "denied",
      ad_user_data: normalized.advertising ? "granted" : "denied", ad_personalization: normalized.personalization ? "granted" : "denied"
    });
    window.gtag("set", "allow_ad_personalization_signals", normalized.personalization);
    choices = normalized;
    syncMeasurement();
    if (normalized.analytics) document.dispatchEvent(new Event("hhb-analytics-consent"));
    track("consent_update", { element_type: "consent_control", placement: source, analytics_consent: normalized.analytics ? "granted" : "denied", advertising_consent: normalized.advertising ? "granted" : "denied", personalization_consent: normalized.personalization ? "granted" : "denied" });
    if (!manager.hidden) closeManager();
    else banner.hidden = true;
  }
  function openManager(event) {
    managerTrigger = event.currentTarget;
    const inFooter = managerTrigger === settings;
    const saved = choices || {};
    const fields = preferences.elements;
    fields.analytics.checked = !!saved.analytics;
    fields.advertising.checked = !!saved.advertising;
    fields.personalization.checked = !!saved.personalization;
    banner.toggleAttribute("data-footer-preferences", inFooter);
    placeConsent();
    settings.setAttribute("aria-expanded", String(inFooter));
    summary.hidden = true;
    manager.hidden = false;
    banner.hidden = false;
    manager.scrollTop = 0;
    manager.querySelector("h2").focus({ preventScroll: !inFooter });
  }
  function closeManager() {
    manager.hidden = true;
    summary.hidden = false;
    banner.removeAttribute("data-footer-preferences");
    placeConsent();
    settings.setAttribute("aria-expanded", "false");
    banner.hidden = !!choices;
    if (managerTrigger === settings || !banner.hidden) managerTrigger?.focus({ preventScroll: true });
    managerTrigger = undefined;
  }
  banner.querySelector("[data-consent-accept]").addEventListener("click", () => applyChoices({ analytics: true, advertising: true, personalization: true }, "initial_banner"));
  banner.querySelector("[data-consent-manage]").addEventListener("click", openManager);
  settings.addEventListener("click", event => {
    if (settings.getAttribute("aria-expanded") === "true") closeManager();
    else openManager(event);
  });
  manager.querySelector("[data-consent-reject]").addEventListener("click", () => applyChoices({}, "cookie_manager"));
  manager.querySelector("[data-consent-close]").addEventListener("click", closeManager);
  manager.addEventListener("keydown", event => {
    if (event.key === "Escape") { event.preventDefault(); closeManager(); }
  });
  preferences.addEventListener("submit", event => {
    event.preventDefault();
    const fields = preferences.elements;
    applyChoices({ analytics: fields.analytics.checked, advertising: fields.advertising.checked, personalization: fields.personalization.checked }, "cookie_manager");
  });
  if (!choices) banner.hidden = false;

  let pageRecorded = false;
  document.addEventListener("focusin", (event) => {
    const form = event.target.closest("main form");
    if (form && !startedForms.has(form) && track("form_start", { element_type: "form", placement: form.id || "unnamed_form" })) {
      startedForms.add(form);
    }
  });
  document.addEventListener("click", (event) => {
    const target = event.target.closest("a[href],button,summary");
    if (choices?.analytics !== true || !target || target.matches("[data-cookie-banner] *,[data-consent-settings]")) return;
    const placement = target.dataset.analyticsLocation || (target.closest("header") ? "header" : target.closest("footer") ? "footer" : target.closest("form") ? "form" : "content");
    const base = { placement, link_text: safeText(target.dataset.analyticsLabel || target.textContent || target.getAttribute("aria-label")), element_type: target.tagName.toLowerCase() };
    const detail = target.closest("details");
    if (target.matches("summary") && detail) {
      if (!detail.open) track(detail.closest(".faq-list") ? "faq_open" : "product_detail_open", {
        ...base, content_topic: base.link_text, section_id: detail.closest("section[id]")?.id
      });
      return;
    }
    track("ui_click", base);
    if (target.matches(".button,[data-analytics-label]")) track("cta_click", { ...base, cta_name: base.link_text });
    if (!target.matches("a[href]")) return;
    const href = target.getAttribute("href") || "";
    if (href.startsWith("mailto:") || href.startsWith("tel:")) {
      const method = href.startsWith("mailto:") ? "email" : "phone";
      track(`${method}_click`, base);
      track("contact_intent", { ...base, contact_method: method });
      return;
    }
    let link;
    try { link = new URL(href, location.href); } catch { return; }
    const plan = target.hasAttribute("data-subscription-plan")
      ? { placement, pack_size: target.dataset.packSize, subscription_frequency: target.dataset.subscriptionPlan } : null;
    if (plan) track("subscription_plan_selected", plan);
    if (link.hostname === "wa.me") {
      track("whatsapp_click", { ...base, destination_hostname: "wa.me" });
      if (plan) {
        track("subscription_enquiry_handoff", { ...plan, contact_method: "whatsapp" });
      } else {
        track("contact_intent", { ...base, contact_method: "whatsapp" });
      }
      return;
    }
    if (/\.(pdf|docx?|xlsx?|csv|zip)$/i.test(link.pathname)) {
      track("file_download", { ...base, destination_path: destination(href) });
    } else if (link.origin === location.origin && link.pathname !== location.pathname) {
      const navigation = { ...base, destination_path: link.pathname.replace(/\/$/, "") || "/" };
      track("internal_link_click", navigation);
      if (/\/(request-a-batch|try-fresh-goat-milk-in-pune|goat-milk-subscription)$/.test(navigation.destination_path) ||
          (navigation.destination_path === "/fresh-goat-milk" && link.hash === "#trial-request")) {
        track("order_flow_enter", navigation);
      }
    } else if (/^(www\.)?(linkedin\.com|instagram\.com|facebook\.com|youtube\.com)$/i.test(link.hostname)) {
      track("social_click", { ...base, destination_hostname: link.hostname });
    } else if (/^https?:$/.test(link.protocol) && link.origin !== location.origin) {
      track("outbound_click", { ...base, destination_hostname: link.hostname });
    }
  });
  let scrollFrame;
  addEventListener("scroll", () => {
    if (choices?.analytics !== true || scrollFrame !== undefined) return;
    scrollFrame = requestAnimationFrame(() => {
      scrollFrame = undefined;
      const distance = document.documentElement.scrollHeight - innerHeight;
      if (distance < 1) return;
      const percent = (scrollY + 1) / distance * 100;
      for (const mark of [25, 50, 75, 90, 100]) {
        if (percent >= mark && !scrollMarks.has(mark) && track("scroll_depth", { percent_scrolled: mark })) scrollMarks.add(mark);
      }
    });
  }, { passive: true });
  const sections = document.querySelectorAll("main section");
  const observer = "IntersectionObserver" in window ? new IntersectionObserver(entries => {
    for (const entry of entries) {
      if (!entry.isIntersecting || document.hidden) continue;
      const section = entry.target;
      const label = section.id || section.getAttribute("aria-label") || section.querySelector("h1,h2")?.textContent;
      const sectionId = safeText(label).toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "");
      if (sectionId && !viewedSections.has(sectionId) && track("section_view", { section_id: sectionId })) viewedSections.add(sectionId);
    }
  }, { rootMargin: "0px 0px -30% 0px" }) : null;

  document.querySelectorAll("video").forEach(video => {
    let started = false;
    const progress = new Set();
    const placement = video.id || "content_video";
    video.addEventListener("play", () => {
      if (!started && track("video_start", { element_type: "video", placement })) started = true;
    });
    video.addEventListener("timeupdate", () => {
      if (!video.duration || choices?.analytics !== true) return;
      const percent = video.currentTime / video.duration * 100;
      for (const mark of [25, 50, 75]) {
        if (percent >= mark && !progress.has(mark)) {
          progress.add(mark);
          track("video_progress", { element_type: "video", placement, video_percent: mark });
        }
      }
    });
    video.addEventListener("ended", () => track("video_complete", { element_type: "video", placement }));
  });

  let visibleSince = null;
  let visibleTime = 0;
  let engagementTimer;
  const engagementMarks = [10, 30, 60, 120];
  function syncVisibility() {
    clearTimeout(engagementTimer);
    if (visibleSince !== null) {
      visibleTime += performance.now() - visibleSince;
      visibleSince = null;
    }
    if (choices?.analytics !== true || document.hidden) return;
    while (engagementMarks.length && visibleTime >= engagementMarks[0] * 1000) {
      track("engaged_view", { engagement_seconds: engagementMarks.shift() });
    }
    if (!engagementMarks.length) return;
    visibleSince = performance.now();
    engagementTimer = setTimeout(syncVisibility, Math.max(0, engagementMarks[0] * 1000 - visibleTime));
  }

  function syncMeasurement() {
    startGoogleTags();
    if (choices?.analytics === true) {
      if (pagePath.endsWith("/try-fresh-goat-milk-in-pune") && !vitalsRequested) {
        vitalsRequested = true;
        const startVitals = () => {
          if (!choices?.analytics) { vitalsRequested = false; return; }
          void import("web-vitals").then(({ onLCP, onCLS, onINP }) => {
            const report = ({ name, value, rating }) => track("web_vital", {
              metric_name: name, metric_rating: rating, metric_value: name === "CLS" ? value : Math.round(value)
            });
            onLCP(report);
            onCLS(report);
            onINP(report);
          }).catch(() => { vitalsRequested = false; });
        };
        if ("requestIdleCallback" in window) window.requestIdleCallback(startVitals, { timeout: 2000 });
        else setTimeout(startVitals, 0);
      }
      if (!pageRecorded) {
        pageRecorded = track("page_view", { element_type: "page" });
      }
      sections.forEach(section => observer?.observe(section));
    } else {
      observer?.disconnect();
    }
    syncVisibility();
  }
  document.addEventListener("visibilitychange", syncVisibility);
  syncMeasurement();
}
