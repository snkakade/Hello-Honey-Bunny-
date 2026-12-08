import { enableAddressSearch } from "./address-autocomplete";
import { scrollToSection } from "./page-scroll";
import { isFulfilmentMethod, type FulfilmentMethod } from "../data/checkout-fulfilment";
import { formatTrialPrice, trialCollectionEstimate, trialDeliveryEstimate } from "../data/trial";
import { razorpayBrand, type CheckoutContact, analyticsConsent, checkoutAnalyticsIdentity, loadCheckout, openCheckoutConfirmation, track, trackCheckoutOnce, type PaymentReply } from "./razorpay-checkout";

type Selection = { pinCode: string; productId: "MILK-500" | "MILK-1L"; quantity: number };
type Quote = {
  requestId: string;
  productId?: Selection["productId"];
  totalPaise: number;
  quantity?: number;
  coupon?: string;
  discountPaise?: number;
  deliveryDiscountPaise?: number;
  deliveryFeePaise: number;
  subtotalPaise: number;
  method: FulfilmentMethod;
  state: "pending" | "approved" | "expired" | "declined" | "recorded" | "sold_out";
  paymentStatus: string;
  purchase?: object;
  handoverAt: number | null;
  expiresAt?: number;
  fulfilmentReview?: boolean;
  mode?: "test" | "live";
  instant?: boolean;
};
type Options = { enabled: boolean; discountPaise?: number; deliveryDiscountPaise?: number; deliveryAvailable?: boolean; subtotalPaise: number; deliveryFeePaise: number; mode?: "test" | "live"; instant?: boolean; stockAvailable?: boolean; whatsappUpdatesAvailable?: boolean };

const panel = document.querySelector<HTMLElement>("#trial-online-payment");
const orderForm = document.querySelector<HTMLFormElement>("#trial-form");
const form = document.querySelector<HTMLFormElement>("#trial-payment-form");
const firstName = document.querySelector<HTMLInputElement>("#trial-checkout-first-name");
const lastName = document.querySelector<HTMLInputElement>("#trial-checkout-last-name");
const email = document.querySelector<HTMLInputElement>("#trial-checkout-email");
const privacy = document.querySelector<HTMLElement>("#trial-payment-privacy");
const phone = document.querySelector<HTMLInputElement>("#trial-checkout-phone");
const address = document.querySelector<HTMLTextAreaElement>("#trial-checkout-address");
const house = document.querySelector<HTMLInputElement>("#trial-checkout-house");
const addressField = document.querySelector<HTMLElement>("#trial-checkout-address-field");
const contactFields = document.querySelector<HTMLElement>("#trial-checkout-contact-fields");
const breakdown = document.querySelector<HTMLElement>("#trial-payment-quote");
const back = document.querySelector<HTMLButtonElement>("#trial-payment-back");
const submit = document.querySelector<HTMLButtonElement>("#trial-payment-request");
const refresh = document.querySelector<HTMLButtonElement>("#trial-payment-refresh");
const pay = document.querySelector<HTMLButtonElement>("#trial-payment-pay");
const status = document.querySelector<HTMLElement>("#trial-payment-status");
const testMode = document.querySelector<HTMLElement>("#trial-payment-test-mode");
const lead = document.querySelector<HTMLElement>(".trial-reassurance");

if (panel && orderForm && form && firstName && lastName && email && privacy && phone && address && house && addressField && contactFields && breakdown && back && submit && refresh && pay && status) {
  const storageKey = "hhb_checkout_session";
  const handoverDate = new Intl.DateTimeFormat("en-IN", { timeZone: "Asia/Kolkata", weekday: "short", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });
  let selection: Selection | null = null;
  let options: Options | null = null;
  let quote: Quote | null = null;
  let access = "";
  let poll = 0;
  let checking = false;
  let paymentInProgress = false;
  let paymentAttempted = false;
  let paymentDismissed = false;
  let pendingDeliveryPin = "";
  let repricingDelivery = false;
  let deliveryMessage = "";
  const checkoutHeading = panel.querySelector("#trial-payment-heading")!;
  const packActions = panel.querySelector("#trial-payment-pack-actions")!;
  const activeTotals = form.querySelector<HTMLElement>("#trial-active-totals")!;
  const deliveryQuoteStatus = form.querySelector<HTMLElement>("#trial-delivery-quote-status")!;
  const retryDelivery = form.querySelector<HTMLButtonElement>("#trial-delivery-retry")!;
  const deliveryFee = panel.querySelector<HTMLElement>("[data-option-delivery-fee]")!;
  const couponInput = form.querySelector<HTMLInputElement>("#trial-coupon")!;
  const couponApply = form.querySelector<HTMLButtonElement>("#trial-coupon-apply")!;
  const couponRemove = form.querySelector<HTMLButtonElement>("#trial-coupon-remove")!;
  const couponStatus = form.querySelector<HTMLElement>("#trial-coupon-status")!;
  let appliedCoupon = "";
  let applyingCoupon = false;
  const couponPayload = () => appliedCoupon ? { couponCode: appliedCoupon } : {};

  const packLabel = (id: Selection["productId"] | undefined) => id === "MILK-1L" ? "1 litre" : "500 ml";
  const commerce = (productId: Selection["productId"] | undefined, subtotal: number, quantity = selection?.quantity ?? 1) => ({
    currency: "INR", value: subtotal / 100,
    items: productId ? [{ item_id: productId, item_name: "Fresh Goat Milk", item_variant: productId === "MILK-500" ? "500 ml" : "1 litre", quantity, price: subtotal / (100 * quantity) }] : undefined
  });
  const pricedCart = (approved: Quote) => ({
    ...commerce(approved.productId ?? selection?.productId, approved.subtotalPaise, approved.quantity),
    checkout_total: approved.totalPaise / 100,
    coupon: approved.coupon,
    shipping: approved.deliveryFeePaise / 100,
    shipping_tier: approved.method,
    placement: "trial_order",
    form_type: "one_off"
  });
  const outcome = (stage: string, result: string, method?: FulfilmentMethod) =>
    track("checkout_outcome", { checkout_stage: stage, checkout_result: result, checkout_outcome_label: `${stage}: ${result.replaceAll("_", " ")}`, form_type: "one_off", shipping_tier: method });

  const saveAccess = (value: string) => {
    try { if (value) sessionStorage.setItem(storageKey, value); else sessionStorage.removeItem(storageKey); } catch {}
  };

  async function post<T>(path: string, body: object, credential = access): Promise<T> {
    const response = await fetch(`/api/checkout/${path}`, {
      method: "POST", headers: { "Content-Type": "application/json", ...(credential ? { Authorization: `Bearer ${credential}` } : {}) },
      body: JSON.stringify(body), cache: "no-store", signal: AbortSignal.timeout(12000)
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error ?? "Checkout is temporarily unavailable. Please try again.");
    return result;
  }

  const setOpen = (open: boolean) => {
    panel.hidden = !open;
    orderForm.hidden = open;
    if (lead) lead.hidden = open;
    if (open) {
      panel.querySelector("h3")?.focus({ preventScroll: true });
      scrollToSection(panel);
    }
    else {
      orderForm.querySelector<HTMLInputElement>('input[name="pack"]:checked')?.focus();
      document.dispatchEvent(new Event("hhb-pack-selection-open"));
    }
  };
  const method = () => {
    const value = new FormData(form).get("fulfilment");
    return isFulfilmentMethod(value) ? value : "delivery";
  };
  const showTotals = (next: Quote) => {
    const milkDiscount = next.discountPaise ?? 0;
    const deliveryDiscount = next.deliveryDiscountPaise ?? 0;
    const discount = milkDiscount + deliveryDiscount;
    breakdown.hidden = false;
    breakdown.querySelector("[data-payment-subtotal]")!.textContent = formatTrialPrice(next.subtotalPaise + milkDiscount);
    breakdown.querySelector("[data-payment-delivery]")!.textContent = formatTrialPrice(next.deliveryFeePaise + deliveryDiscount);
    breakdown.querySelector<HTMLElement>("[data-coupon-discount]")!.hidden = !discount;
    breakdown.querySelector("[data-coupon-saving]")!.textContent = discount ? `−${formatTrialPrice(discount)}` : "";
    breakdown.querySelector("[data-payment-total]")!.textContent = formatTrialPrice(next.totalPaise);
  };
  const updateOptions = () => {
    const delivery = method() === "delivery";
    form.querySelector<HTMLElement>("#trial-collection-note")!.hidden = delivery;
    addressField.hidden = !delivery;
    address.disabled = !delivery;
    address.required = delivery;
    house.disabled = !delivery;
    house.required = delivery;
    if (!options) return;
    const soldOut = options.stockAvailable === false;
    if (delivery && options.enabled && !soldOut) {
      void enableAddressSearch(form, () => pendingDeliveryPin ? undefined : selection?.pinCode, updateDeliveryPin, () => !paymentInProgress && !repricingDelivery && !applyingCoupon);
    }
    const awaitingDelivery = delivery && !!pendingDeliveryPin;
    deliveryFee.textContent = pendingDeliveryPin ? "" : formatTrialPrice(options.deliveryFeePaise + (options.deliveryDiscountPaise ?? 0));
    deliveryQuoteStatus.hidden = !awaitingDelivery || !deliveryMessage;
    deliveryQuoteStatus.textContent = deliveryMessage;
    retryDelivery.hidden = !awaitingDelivery || repricingDelivery;
    const now = new Date();
    const collectionTiming = trialCollectionEstimate(now);
    panel.querySelectorAll("[data-collection-timing]").forEach(item => {
      item.textContent = collectionTiming ? ` · ${collectionTiming}` : "";
    });
    panel.querySelector("#trial-checkout-delivery-date")!.textContent = pendingDeliveryPin ? "Confirm the updated delivery quote." : trialDeliveryEstimate(now);
    const fee = delivery ? options.deliveryFeePaise : 0;
    activeTotals.hidden = awaitingDelivery;
    activeTotals.querySelector("[data-active-pack]")!.textContent = `${selection?.quantity ?? 1} × ${packLabel(selection?.productId)}`;
    const milkDiscount = options.discountPaise ?? 0;
    const deliveryDiscount = delivery ? options.deliveryDiscountPaise ?? 0 : 0;
    const discount = milkDiscount + deliveryDiscount;
    activeTotals.querySelector("[data-active-subtotal]")!.textContent = formatTrialPrice(options.subtotalPaise + milkDiscount);
    activeTotals.querySelector<HTMLElement>("[data-coupon-discount]")!.hidden = !discount;
    activeTotals.querySelector("[data-coupon-saving]")!.textContent = discount ? `−${formatTrialPrice(discount)}` : "";
    couponRemove.hidden = !appliedCoupon;
    couponApply.disabled = couponRemove.disabled = applyingCoupon || repricingDelivery || submit.disabled;
    activeTotals.querySelector("[data-active-delivery]")!.textContent = formatTrialPrice(fee + deliveryDiscount);
    activeTotals.querySelector("[data-active-total]")!.textContent = formatTrialPrice(options.subtotalPaise + fee);
    contactFields.hidden = !options.enabled || soldOut;
    retryDelivery.disabled = submit.disabled;
    back.disabled = repricingDelivery || applyingCoupon || submit.disabled;
    submit.hidden = !options.enabled || soldOut || awaitingDelivery || applyingCoupon;
    privacy.hidden = submit.hidden || !options.instant;
  };
  window.setInterval(() => { if (!form.hidden && !panel.hidden) updateOptions(); }, 15_000);
  form.addEventListener("change", event => {
    updateOptions();
    if (event.target instanceof HTMLInputElement && event.target.name === "fulfilment") {
      track("checkout_fulfilment_select", { shipping_tier: method(), ...(options ? commerce(selection?.productId, options.subtotalPaise) : {}) });
    }
  });

  const canChangePack = (next: Quote | null) => !next ||
    (next.state !== "recorded" && ["UNPAID", "PROCESSING", "FAILED"].includes(next.paymentStatus));

  const checkStatus = async (silent = false) => {
    if (!access || checking || panel.hidden || paymentInProgress) return;
    const credential = access;
    checking = true;
    refresh.disabled = true;
    try {
      const next = await post<Quote>("guest-status", { refreshPayment: !silent }, credential);
      if (access === credential && !paymentInProgress) renderQuote(next);
    } catch (error) {
      if (!silent) status.textContent = error instanceof Error ? error.message : "Could not check the order. Please try again.";
    } finally {
      checking = false;
      refresh.disabled = false;
    }
  };

  const renderQuote = (next: Quote) => {
    if (testMode && next.mode) testMode.hidden = next.mode !== "test";
    const latest = quote?.state !== next.state || quote?.paymentStatus !== next.paymentStatus;
    quote = next;
    if (next.paymentStatus === "CAPTURED" && openCheckoutConfirmation(storageKey, access, false, next.method)) return;
    form.hidden = true;
    submit.hidden = true;
    const active = next.state === "pending" || next.state === "approved";
    const pendingPayment = next.paymentStatus === "AUTHORIZED";
    refresh.hidden = !(next.state === "pending" || pendingPayment);
    pay.hidden = next.state !== "approved" || pendingPayment;
    privacy.hidden = pay.hidden;
    if (back.parentElement !== packActions) packActions.append(back);
    back.textContent = "Change pack";
    back.hidden = !canChangePack(next);
    back.disabled = paymentInProgress;
    showTotals(next);
    if (!active) window.clearInterval(poll);
    else if (!poll) poll = window.setInterval(() => { if (!document.hidden) void checkStatus(true); }, 10000);
    if (!latest) return;
    const reference = ` Order reference: ${next.requestId}.`;
    const when = next.handoverAt ? handoverDate.format(next.handoverAt * 1000) : "";
    if (next.state === "pending") {
      status.textContent = "We’re checking stock and timing. Keep this tab open or return to it to pay once we confirm." + reference;
    } else if (next.state === "approved") {
      const label = next.method === "delivery" ? "Delivery booked for" : "Collection booked for";
      status.textContent = pendingPayment ? "Payment is awaiting verification." + reference
        : paymentDismissed ? "Payment window closed. Pay now to retry, or change your pack."
        : next.paymentStatus === "FAILED" ? "Payment failed. You can retry or change your pack."
        : next.instant ? "Pay securely with Razorpay to place your order."
        : `${label} ${when}. Select Pay Now to complete your order.`;
    } else if (next.state === "recorded") {
      const handover = next.method === "delivery" ? "Delivery" : "Collection";
      status.textContent = next.fulfilmentReview ? "Payment received. We’ll contact you about availability or a refund." + reference
        : next.paymentStatus === "CAPTURED"
        ? (next.instant
          ? next.method === "delivery" ? "Payment verified. Your delivery order is confirmed." : "Payment verified. Your order is confirmed. We’ll share the handover details on WhatsApp."
          : `Payment verified. ${handover} confirmed for ${when}.`) + reference
        : "A payment or refund is already recorded for this order." + reference;
    } else {
      status.textContent = next.state === "sold_out" ? "This pack is sold out. Go back to choose another pack."
        : next.state === "expired" ? "This checkout expired. Go back to start a new order." : "We couldn’t confirm that arrangement. Go back to choose another option.";
    }
  };

  const updateCoupon = async (code: string) => {
    if (!selection || !options?.enabled || repricingDelivery || applyingCoupon || submit.disabled) return;
    applyingCoupon = true;
    updateOptions();
    couponStatus.hidden = false;
    couponStatus.textContent = "Checking coupon…";
    try {
      const updated = await post<Options>("guest-options", { ...selection, couponCode: code }, "");
      if (!updated.enabled || !Number.isSafeInteger(updated.subtotalPaise) ||
          !Number.isSafeInteger(updated.deliveryFeePaise) || (code && !updated.discountPaise)) {
        throw new Error("The coupon could not be applied. Try again.");
      }
      appliedCoupon = code;
      couponInput.value = code;
      couponInput.removeAttribute("aria-invalid");
      options = updated;
      couponStatus.textContent = code ? "Coupon applied." : "Coupon removed.";
    } catch (error) {
      couponInput.setAttribute("aria-invalid", "true");
      couponStatus.textContent = error instanceof Error ? error.message : "Couldn’t check the coupon. Try again.";
    } finally {
      applyingCoupon = false;
      updateOptions();
    }
  };

  couponApply.addEventListener("click", () => {
    if (!couponInput.value.trim()) {
      couponStatus.hidden = false;
      couponStatus.textContent = "Enter a coupon code.";
      couponInput.focus();
      return;
    }
    void updateCoupon(couponInput.value.trim());
  });
  couponInput.addEventListener("keydown", event => {
    if (event.key === "Enter") { event.preventDefault(); couponApply.click(); }
  });
  couponRemove.addEventListener("click", () => { void updateCoupon(""); });

  const updateDeliveryPin = async (pinCode: string) => {
    if (!selection || !options || paymentInProgress || repricingDelivery || applyingCoupon) return "Please wait for the current checkout update.";
    const destination = { ...selection, pinCode };
    pendingDeliveryPin = pinCode;
    repricingDelivery = true;
    deliveryMessage = "Updating delivery quote…";
    updateOptions();
    try {
      const updated = await post<Options>("guest-options", { ...destination, ...couponPayload() }, "");
      if (!Number.isSafeInteger(updated.subtotalPaise) || !Number.isSafeInteger(updated.deliveryFeePaise) || !updated.enabled || updated.deliveryAvailable === false) {
        deliveryMessage = "Delivery is unavailable for this address. Try another address, pickup or your own Porter.";
        return "";
      }
      if (submit.disabled || form.hidden || panel.hidden) return "";
      selection = destination;
      const input = document.querySelector<HTMLInputElement>("#trial-pin");
      if (input) {
        input.value = pinCode;
        input.dispatchEvent(new CustomEvent("hhb-repriced", { detail: updated }));
      }
      access = "";
      saveAccess("");
      options = updated;
      if (updated.stockAvailable === false) status.textContent = "That quantity is unavailable. Go back to choose fewer packs or another size.";
      pendingDeliveryPin = "";
      deliveryMessage = "";
      return `PIN updated to ${pinCode}`;
    } catch {
      deliveryMessage = "Couldn’t update delivery fees. Retry, or choose pickup or your own Porter.";
      return "";
    } finally {
      repricingDelivery = false;
      if (!form.hidden && !panel.hidden) updateOptions();
    }
  };
  retryDelivery.addEventListener("click", () => { if (pendingDeliveryPin) void updateDeliveryPin(pendingDeliveryPin); });

  document.addEventListener("hhb-trial-checkout-open", async event => {
    if (!panel.hidden) return;
    const started = performance.now();
    const { pinCode, productId, quantity = 1, preflight, collectionOnly } = (event as CustomEvent<Selection & { preflight?: Options; collectionOnly?: boolean }>).detail;
    const preserveAddress = selection?.pinCode === pinCode;
    if (!preserveAddress) {
      address.value = "";
      house.value = "";
      form.querySelector<HTMLInputElement>("[data-address-input]")!.value = "";
    }
    appliedCoupon = "";
    couponInput.value = "";
    couponInput.removeAttribute("aria-invalid");
    couponStatus.hidden = true;
    selection = { pinCode, productId, quantity };
    const deliveryOption = form.querySelector<HTMLElement>("[data-delivery-option]")!;
    const deliveryRadio = deliveryOption.querySelector<HTMLInputElement>("input")!;
    if (collectionOnly || !preserveAddress || deliveryRadio.disabled) {
      if (collectionOnly) form.querySelector<HTMLInputElement>('[value="pickup"]')!.checked = true;
      else deliveryRadio.checked = true;
    }
    pendingDeliveryPin = "";
    deliveryMessage = "";
    checkoutHeading.append(back);
    back.textContent = "Back to pack";
    setOpen(true);
    back.hidden = true;
    if (testMode) testMode.hidden = true;
    status.textContent = "Checking prices…";
    try {
      options = preflight ?? await post<Options>("guest-options", selection, "");
      deliveryOption.hidden = !!collectionOnly || options.deliveryAvailable === false;
      deliveryRadio.disabled = deliveryOption.hidden;
      if (deliveryOption.hidden) form.querySelector<HTMLInputElement>('[value="pickup"]')!.checked = true;
      if (!Number.isSafeInteger(options.subtotalPaise) || !Number.isSafeInteger(options.deliveryFeePaise)) {
        outcome("options", "unavailable");
        status.textContent = "Checkout is temporarily unavailable for this PIN. Please try again later.";
        return;
      }
      if (testMode) testMode.hidden = options.mode !== "test";
      form.hidden = false;
      const messageSlot = form.querySelector("[data-whatsapp-update-slot]")!;
      const messageOption = form.querySelector<HTMLTemplateElement>("#checkout-whatsapp-template")!;
      messageSlot.replaceChildren(...(options.whatsappUpdatesAvailable ? [messageOption.content.cloneNode(true)] : []));
      contactFields.hidden = !options.enabled;
      submit.hidden = !options.enabled;
      submit.textContent = options.instant ? "Pay Now" : "Check availability";
      submit.dataset.analyticsLabel = submit.textContent;
      updateOptions();
      status.textContent = options.stockAvailable === false ? "That quantity is unavailable. Go back to choose fewer packs or another size." : options.enabled ? (options.instant ? "" : "We’ll confirm availability and timing before you pay.") :
        "Online payment is temporarily unavailable. Please check back to place your order.";
      if (options.enabled) {
        if (options.stockAvailable !== false) track("checkout_form_ready", { form_type: "one_off", duration_ms: Math.round(performance.now() - started) });
      } else outcome("options", "payments_unavailable");
    } catch {
      outcome("options", "load_error");
      status.textContent = "Online checkout could not load. Please go back and try again.";
    } finally {
      back.hidden = false;
    }
  });

  back.addEventListener("click", async () => {
    if (repricingDelivery || applyingCoupon || paymentInProgress || !canChangePack(quote)) return;
    if (access && (paymentAttempted || quote?.paymentStatus === "PROCESSING")) {
      if (checking) {
        status.textContent = "Checking the order. Try changing the pack again in a moment.";
        return;
      }
      checking = true;
      back.disabled = pay.disabled = refresh.disabled = true;
      status.textContent = "Checking payment status before changing your pack…";
      try {
        const next = await post<Quote>("guest-status", { refreshPayment: true });
        if (!canChangePack(next)) { renderQuote(next); return; }
      } catch {
        status.textContent = "We couldn’t check the last payment. Select Change pack to try again.";
        return;
      } finally {
        checking = false;
        back.disabled = pay.disabled = refresh.disabled = false;
      }
    }
    window.clearInterval(poll);
    poll = 0;
    quote = null;
    options = null;
    paymentAttempted = false;
    paymentDismissed = false;
    access = "";
    saveAccess("");
    form.hidden = true;
    breakdown.hidden = true;
    submit.hidden = true;
    refresh.hidden = true;
    pay.hidden = true;
    setOpen(false);
  });
  refresh.addEventListener("click", () => { void checkStatus(); });

  form.addEventListener("submit", async event => {
    event.preventDefault();
    const choice = method();
    if (!selection || !options?.enabled || options.stockAvailable === false || submit.disabled || applyingCoupon ||
        (choice === "delivery" && (pendingDeliveryPin || form.dataset.addressPending))) return;
    access ||= Array.from(crypto.getRandomValues(new Uint8Array(32)), byte => byte.toString(16).padStart(2, "0")).join("");
    saveAccess(access);
    submit.disabled = true;
    back.disabled = true;
    status.textContent = options.instant ? "Preparing your payment…" : "Sending your request…";
    try {
      const next = await post<Quote>("guest-request", {
        ...selection, ...couponPayload(), firstName: firstName.value, lastName: lastName.value, email: email.value, phone: phone.value, address: choice === "delivery" ? address.value : undefined, house: choice === "delivery" ? house.value : undefined, method: choice,
        expectedTotalPaise: options.subtotalPaise + (choice === "delivery" ? options.deliveryFeePaise : 0),
        ...(new FormData(form).has("whatsappUpdates") ? { whatsappUpdates: true } : {}),
        orderAttribution: Reflect.get(window, "hhbAnalytics")?.checkoutOrderAttribution?.(),
        analyticsClient: await checkoutAnalyticsIdentity()
      });
      if (next.state === "approved" || next.state === "pending") {
        trackCheckoutOnce("add_to_cart", next.requestId, pricedCart(next));
      }
      renderQuote(next);
      track("add_shipping_info", { ...commerce(selection.productId, next.subtotalPaise), shipping_tier: next.method });
      outcome("order", next.state === "approved" ? "ready" : "pending", next.method);
      if (options.instant && next.state === "approved" && next.paymentStatus !== "AUTHORIZED") await openPayment(submit);
    } catch (error) {
      outcome("order", "request_error", choice);
      status.textContent = error instanceof Error ? error.message : "Your request could not be sent. Try again.";
    } finally {
      submit.disabled = false;
      back.disabled = false;
    }
  });

  const openPayment = async (button: HTMLButtonElement) => {
    if (quote?.state !== "approved" || checking || paymentInProgress || !canChangePack(quote)) return;
    const approved = quote;
    const credential = access;
    paymentInProgress = true;
    paymentAttempted = true;
    paymentDismissed = false;
    back.disabled = true;
    pay.disabled = true;
    status.textContent = "Opening Razorpay…";
    const release = () => { paymentInProgress = false; pay.disabled = false; back.disabled = false; };
    try {
      const [order, Razorpay] = await Promise.all([
        post<{ orderId: string; providerOrderId: string; keyId: string; amount: number; currency: string; checkoutContact?: CheckoutContact }>(
          "create-order", { quoteId: approved.requestId }, credential
        ),
        loadCheckout()
      ]);
      if (order.amount !== approved.totalPaise || order.currency !== "INR") throw new Error("The payment total changed. Check the order status before paying.");
      trackCheckoutOnce("add_to_cart", approved.requestId, pricedCart(approved));
      let verifying = false;
      const checkout = new Razorpay({
        ...razorpayBrand, key: order.keyId, order_id: order.providerOrderId, amount: order.amount, currency: order.currency,
        ...(order.checkoutContact ? { prefill: order.checkoutContact, readonly: { email: true } } : {}),
        timeout: approved.expiresAt ? Math.max(1, approved.expiresAt - Math.floor(Date.now() / 1000)) : undefined,
        modal: { ondismiss: () => {
          if (verifying) return;
          release();
          paymentDismissed = true;
          outcome("payment", "dismissed", approved.method);
          status.textContent = "Payment window closed. Pay now to retry, or change your pack.";
          back.focus({ preventScroll: true });
        } },
        handler: async (payment: PaymentReply) => {
          verifying = true;
          pay.hidden = true;
          privacy.hidden = true;
          status.textContent = "Verifying payment…";
          try {
            const result = await post<{ status: string; purchase?: object; paymentType?: string; fulfilmentReview?: boolean }>("verify", {
              ...payment, orderId: order.orderId
            }, credential);
            if (result.status === "CAPTURED" && result.paymentType) {
              track("add_payment_info", { ...commerce(approved.productId ?? selection?.productId, approved.subtotalPaise), payment_type: result.paymentType, shipping_tier: approved.method });
            }
            if (result.status !== "CAPTURED") outcome("verification", "pending", approved.method);
            if (result.status === "CAPTURED") renderQuote({ ...approved, state: "recorded", paymentStatus: "CAPTURED", fulfilmentReview: result.fulfilmentReview });
            else status.textContent = "Payment is awaiting confirmation. Check the status before trying again.";
          } catch {
            outcome("verification", "error", approved.method);
            status.textContent = "We couldn’t verify the payment yet. Check the status before trying again.";
          } finally {
            release();
            refresh.hidden = quote?.state === "recorded";
          }
        }
      });
      checkout.on("payment.failed", () => {
        outcome("payment", "failed", approved.method);
        status.textContent = "Payment failed. You can try another method in Razorpay.";
        void post<Quote>("guest-status", { refreshPayment: true }, credential).then(next => {
          if (access === credential && quote?.state !== "recorded") renderQuote(next);
        }).catch(() => { refresh.hidden = false; });
      });
      checkout.open();
      if (analyticsConsent()) {
        // GTM's form-submit listener can leave the entire form as the last click element.
        Reflect.get(window, "dataLayer")?.push({
          "gtm.element": button,
          "gtm.elementId": button.id,
          "gtm.elementText": "Pay Now"
        });
      }
      const details = { ...pricedCart(approved), payment_gateway: "razorpay",
        click_text: "Pay Now", link_text: "Pay Now", cta_name: "Pay Now" };
      trackCheckoutOnce("begin_checkout", order.providerOrderId, details);
      track("checkout_payment_open", details);
    } catch {
      outcome("payment", "open_error", approved.method);
      release();
      status.textContent = "Razorpay could not open. Check the status before trying again.";
      refresh.hidden = false;
    }
  };
  pay.addEventListener("click", () => { void openPayment(pay); });

  try { access = sessionStorage.getItem(storageKey) ?? ""; } catch {}
  if (access) {
    void post<Quote>("guest-status", {}).then(next => { setOpen(true); renderQuote(next); }).catch(() => {
      // Keep the capability after an outage so this tab can recover the request on reload.
      access = "";
    });
  }
}
