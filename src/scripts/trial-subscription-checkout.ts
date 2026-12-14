import { enableAddressSearch } from "./address-autocomplete";
import { scrollToSection } from "./page-scroll";
import { formatTrialPrice } from "../data/trial";
import { razorpayBrand, checkoutAnalyticsIdentity, checkoutReference, saveCheckoutReference, loadCheckout, openCheckoutConfirmation, track, trackCheckoutOnce, type SubscriptionReply } from "./razorpay-checkout";

import type { SubscriptionFrequency } from "../data/trial";

type Selection = { pinCode: string; planId: string; sizeMl: number; frequency: SubscriptionFrequency };
type Options = {
  enabled: boolean; eligible: boolean; subtotalPaise: number; deliveryFeePaise: number;
  totalPaise: number; cycleCount: number; drops: number; mode: "test" | "live";
};
type Mandate = { subscriptionId: string; providerSubscriptionId: string; keyId: string };
type Status = { mandateStatus: string; funded: boolean; checkout?: Mandate; purchase?: object };

const panel = document.querySelector<HTMLElement>("#trial-subscription-checkout");
const orderForm = document.querySelector<HTMLFormElement>("#trial-form");

if (panel && orderForm) {
  const form = panel.querySelector<HTMLFormElement>("[data-subscription-form]")!;
  const back = panel.querySelector<HTMLButtonElement>("[data-subscription-back]")!;
  const status = panel.querySelector<HTMLElement>("[data-subscription-status]")!;
  const check = panel.querySelector<HTMLButtonElement>("[data-subscription-status-button]")!;
  const submit = form.querySelector<HTMLButtonElement>('button[type="submit"]')!;
  const firstName = form.querySelector<HTMLInputElement>("#trial-subscription-first-name")!;
  const lastName = form.querySelector<HTMLInputElement>("#trial-subscription-last-name")!;
  const location = form.querySelector<HTMLInputElement>("#trial-subscription-location")!;
  const phone = form.querySelector<HTMLInputElement>('input[type="tel"]')!;
  const address = form.querySelector<HTMLTextAreaElement>("textarea")!;
  const house = form.querySelector<HTMLInputElement>("#trial-subscription-house")!;
  const consent = form.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
  const lead = document.querySelector<HTMLElement>(".trial-reassurance");
  const storageKey = "hhb_subscription_checkout";
  let selection: Selection;
  let options: Options | null = null;
  let access = "";
  let busy = false;
  let submitted = false;

  const setOpen = (open: boolean) => {
    panel.hidden = !open;
    orderForm.hidden = open;
    if (lead) lead.hidden = open;
    if (open) {
      panel.querySelector("h3")?.focus({ preventScroll: true });
      scrollToSection(panel);
    }
    else orderForm.querySelector<HTMLButtonElement>('button[type="submit"]')?.focus();
  };
  const setBusy = (value: boolean) => {
    busy = value;
    submit.disabled = value;
    back.disabled = value;
    check.disabled = value;
  };
  const show = (key: string, text: string) => { panel.querySelector(`[data-subscription-${key}]`)!.textContent = text; };
  const outcome = (stage: string, result: string) => track("checkout_outcome", {
    checkout_stage: stage, checkout_result: result, checkout_outcome_label: `${stage.replaceAll("_", " ")}: ${result.replaceAll("_", " ")}`, form_type: "subscription", subscription_frequency: selection?.frequency
  });
  async function post<T>(route: string, body: object, credential = access): Promise<T> {
    const response = await fetch(`/api/subscription-checkout/${route}`, {
      method: "POST", headers: { "Content-Type": "application/json", ...(credential ? { Authorization: `Bearer ${credential}` } : {}) },
      body: JSON.stringify(body), signal: AbortSignal.timeout(24000)
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error ?? "Subscription checkout is temporarily unavailable. Please try again.");
    return result;
  }
  function saveAccess(value: string) {
    access = value;
    try {
      if (value) sessionStorage.setItem(storageKey, value);
      else sessionStorage.removeItem(storageKey);
    } catch {}
  }

  const updateDeliveryPin = async (pinCode: string) => {
    if (busy || submitted) return "Finish the current subscription attempt before changing the delivery PIN.";
    setBusy(true);
    options = null;
    consent.checked = false;
    const destination = { ...selection, pinCode };
    const totals = form.querySelector<HTMLElement>("[data-subscription-pricing]")!;
    totals.hidden = true;
    show("summary", `Checking delivery for PIN ${pinCode}…`);
    try {
      const updated = await post<Options>("options", { ...destination, verifyPlan: true }, "");
      if (!updated.eligible || !updated.enabled) {
        show("summary", `PIN ${pinCode}`);
        submit.hidden = true;
        return `Subscription delivery is unavailable for PIN ${pinCode}. Choose another address.`;
      }
      selection = destination;
      const input = document.querySelector<HTMLInputElement>("#trial-pin");
      if (input) {
        input.value = pinCode;
        input.dispatchEvent(new Event("input", { bubbles: true }));
      }
      options = updated;
      renderOptions(updated);
      totals.hidden = false;
      submit.hidden = false;
      return `PIN updated to ${pinCode}`;
    } catch {
      submit.hidden = true;
      return "Couldn’t update delivery fees. Select the address again to retry.";
    } finally { setBusy(false); }
  };

  const renderOptions = (available: Options) => {
    panel.querySelector<HTMLElement>("[data-subscription-test]")!.hidden = available.mode !== "test";
    const pack = selection.sizeMl === 1000 ? "1 litre" : "500 ml";
    const total = formatTrialPrice(available.totalPaise);
    show("summary", `${pack} · ${available.drops} deliveries every four weeks`);
    show("milk", formatTrialPrice(available.subtotalPaise));
    show("delivery", formatTrialPrice(available.deliveryFeePaise));
    show("total", total);
    show("terms", `I authorize ${total} every four weeks for up to ${available.cycleCount} billing cycles through Razorpay.`);
    return pack;
  };

  document.addEventListener("hhb-subscription-checkout-open", async event => {
    if (!panel.hidden) return;
    const started = performance.now();
    const previous = selection;
    const { checkoutReference: reference, ...next } =
      (event as CustomEvent<Selection & { checkoutReference?: string }>).detail;
    selection = next;
    saveCheckoutReference(storageKey, reference);
    options = null;
    const consent = form.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    consent.checked = false;
    if (submitted || previous?.pinCode !== selection.pinCode) form.reset();
    submitted = false;
    form.querySelectorAll("details").forEach(item => { item.open = false; });
    form.hidden = true;
    check.hidden = true;
    setOpen(true);
    setBusy(true);
    status.textContent = "Loading your subscription…";
    try {
      options = await post<Options>("options", { ...selection, verifyPlan: true }, "");
      if (!options.enabled || !options.eligible) {
        status.textContent = "Online subscription checkout is unavailable right now. Please try again later.";
        return;
      }
      renderOptions(options);
      form.querySelector<HTMLElement>("[data-subscription-pricing]")!.hidden = false;
      submit.hidden = false;
      status.textContent = "";
      form.hidden = false;
      void enableAddressSearch(form, () => options ? selection?.pinCode : undefined, updateDeliveryPin, () => !busy && !submitted);
      track("checkout_form_ready", { form_type: "subscription", duration_ms: Math.round(performance.now() - started) });
    } catch {
      outcome("subscription_options", "load_error");
      status.textContent = "Online checkout could not load. Go back and try again.";
    } finally { setBusy(false); }
  });

  function render(result: Status) {
    if (result.funded) {
      if (openCheckoutConfirmation(storageKey, access, true)) return;
      form.hidden = true;
      check.hidden = true;
      status.textContent = "Payment verified. We’ll confirm your first delivery date and window.";
      return;
    }
    if (["authenticated", "active", "pending"].includes(result.mandateStatus)) {
      form.hidden = true;
      check.hidden = false;
      check.textContent = "Check subscription status";
      status.textContent = "Your subscription is set up. We’re waiting for confirmation of the first payment.";
      return;
    }
    if (["expired", "cancelled", "completed", "halted"].includes(result.mandateStatus)) {
      check.hidden = true;
      form.hidden = true;
      saveAccess("");
      status.textContent = "This payment session has ended. Go back to choose your plan again.";
      return;
    }
    check.hidden = false;
    if (result.checkout) {
      check.textContent = "Reopen Razorpay";
      status.textContent = "Continue in Razorpay to authorize your subscription.";
      return;
    }
    check.textContent = "Check subscription status";
    status.textContent = "Authorization is still pending. Check the status again before starting another checkout.";
  }

  async function openMandate(mandate: Mandate) {
    const Razorpay = await loadCheckout();
    let verifying = false;
    const checkout = new Razorpay({
      ...razorpayBrand, key: mandate.keyId, subscription_id: mandate.providerSubscriptionId,
      description: "Fresh goat milk subscription", prefill: { contact: phone.value.trim(), name: [firstName.value.trim(), lastName.value.trim()].filter(Boolean).join(" ") },
      modal: { ondismiss: () => {
        if (verifying) return;
        setBusy(false);
        check.hidden = false;
        outcome("subscription_payment", "dismissed");
        status.textContent = "Razorpay was closed. You can reopen it to finish your subscription.";
      } },
      handler: async (payment: SubscriptionReply) => {
        verifying = true;
        form.hidden = true;
        status.textContent = "Verifying your subscription…";
        try {
          render(await post<Status>("verify", { ...payment }));
          outcome("subscription_verification", "verified");
        } catch {
          check.hidden = false;
          status.textContent = "We couldn’t verify your subscription yet. Check the status before trying again.";
          outcome("subscription_verification", "pending");
        } finally { setBusy(false); }
      }
    });
    checkout.on("payment.failed", () => {
      outcome("subscription_payment", "failed");
      status.textContent = "Authorization failed. Try another payment method in Razorpay.";
    });
    checkout.open();
    const pack = selection?.sizeMl === 1000 ? "1 litre" : "500 ml";
    const value = options ? options.subtotalPaise / 100 : undefined;
    trackCheckoutOnce("begin_checkout", mandate.providerSubscriptionId, {
      currency: "INR", value, checkout_reference: checkoutReference(storageKey), checkout_total: options ? options.totalPaise / 100 : undefined,
      shipping: options ? options.deliveryFeePaise / 100 : undefined, shipping_tier: "delivery",
      form_type: "subscription", pack_size: pack, subscription_frequency: selection?.frequency,
      items: [{ item_id: pack === "1 litre" ? "MILK-1L" : "MILK-500", item_name: "Fresh Goat Milk", item_variant: pack,
        quantity: options?.drops, price: value !== undefined && options ? value / options.drops : undefined }]
    });
    track("checkout_payment_open", { payment_gateway: "razorpay", form_type: "subscription", subscription_frequency: selection?.frequency });
  }

  form.addEventListener("submit", async event => {
    event.preventDefault();
    if (!options?.enabled || busy || form.dataset.addressPending) return;
    if (!access) saveAccess(Array.from(crypto.getRandomValues(new Uint8Array(32)), byte => byte.toString(16).padStart(2, "0")).join(""));
    setBusy(true);
    status.textContent = "Opening Razorpay…";
    submitted = true;
    try {
      const mandate = await post<Mandate>("create", {
        ...selection, firstName: firstName.value, lastName: lastName.value, phone: phone.value, address: address.value, house: house.value, mapLocation: location.value, accepted: consent.checked,
        totalPaise: options.totalPaise, cycleCount: options.cycleCount, analyticsClient: await checkoutAnalyticsIdentity()
      });
      await openMandate(mandate);
    } catch (error) {
      setBusy(false);
      check.hidden = false;
      outcome("subscription_payment", "open_error");
      status.textContent = error instanceof Error ? error.message : "Could not open Razorpay. Please try again.";
    }
  });

  check.addEventListener("click", async () => {
    if (!access || busy) return;
    setBusy(true);
    try {
      const next = await post<Status>("status", {});
      if (next.checkout) {
        await openMandate(next.checkout);
        return;
      }
      render(next);
    } catch {
      status.textContent = "Could not check the subscription. Please try again.";
    }
    setBusy(false);
  });
  back.addEventListener("click", () => {
    if (!submitted) saveAccess("");
    form.hidden = true;
    setOpen(false);
  });
  try { access = sessionStorage.getItem(storageKey) ?? ""; } catch {}
  if (access) void post<Status>("status", {}).then(result => {
    if (!orderForm.hidden && !submitted) {
      submitted = true;
      setOpen(true);
      render(result);
    }
  }).catch(() => { /* The original session is still available after a temporary outage. */ });
}
