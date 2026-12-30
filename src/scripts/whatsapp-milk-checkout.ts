import { enquiryReference } from "./enquiry-reference";
import { site, whatsappUrl } from "../config/site";
import { isFulfilmentMethod, type FulfilmentMethod } from "../data/checkout-fulfilment";
import { formatTrialPrice, subscriptionFrequencies, subscriptionQuote, trialPacks, type TrialSelection } from "../data/trial";
import { bindDeliveryEstimate } from "./delivery-estimate";
import { scrollToSection } from "./page-scroll";

type CheckoutSelection = { order: TrialSelection; pinCode: string };
const placement = "fresh_milk_checkout";
const validPin = (pin: string) => /^[1-9]\d{5}$/.test(pin);
const fulfilmentLabel: Record<FulfilmentMethod, string> = {
  delivery: "Home delivery", pickup: "Customer pickup", courier: "Customer-booked Porter"
};

const panel = document.querySelector<HTMLElement>("#fresh-milk-checkout");
const orderForm = document.querySelector<HTMLFormElement>("#trial-form[data-analytics-location='fresh_milk_order']");
const orderPin = orderForm?.querySelector<HTMLInputElement>("#trial-pin");

if (panel && orderForm && orderPin) {
  const form = panel.querySelector<HTMLFormElement>("form")!;
  const options = form.querySelector<HTMLFieldSetElement>("[data-fulfilment-options]")!;
  const pinField = form.querySelector<HTMLElement>("[data-checkout-delivery]")!;
  const pinInput = panel.querySelector<HTMLInputElement>("#fresh-milk-checkout-pin")!;
  const submit = form.querySelector<HTMLButtonElement>('button[type="submit"]')!;
  const error = panel.querySelector<HTMLElement>("#fresh-milk-checkout-error")!;
  const selection = panel.querySelector<HTMLElement>("[data-checkout-selection]")!;
  const feeRow = panel.querySelector<HTMLElement>("[data-checkout-fee-row]")!;
  const totalRow = panel.querySelector<HTMLElement>("[data-checkout-total-row]")!;
  const lead = orderForm.parentElement?.querySelector<HTMLElement>(".trial-reassurance");
  const show = (name: string, text: string) => { panel.querySelector(`[data-checkout-${name}]`)!.textContent = text; };
  const track = (name: string, data: object) => Reflect.get(window, "hhbTrack")?.(name, { placement, ...data });
  let activeOrder: TrialSelection | undefined;
  let feePaise: number | null = null;
  let quotePending = false;
  let revision = 0;

  const fulfilment = (): FulfilmentMethod => {
    const method = new FormData(form).get("fulfilment");
    return isFulfilmentMethod(method) ? method : "delivery";
  };
  const packSize = (order: TrialSelection) => order.kind === "one_off" ? order.size : order.sizeMl === 1000 ? "1 litre" : "500 ml";
  const orderAmounts = (order: TrialSelection) => {
    if (order.kind === "subscription") {
      const plan = subscriptionQuote(order.sizeMl, order.frequency);
      return { milk: plan.pricePaise, fee: plan.deliveryPaise, total: plan.totalPaise };
    }
    const milk = trialPacks.find(pack => pack.size === order.size)!.price * 100;
    const fee = fulfilment() === "delivery" ? feePaise : 0;
    return { milk, fee, total: fee === null ? null : milk + fee };
  };
  const clearError = () => {
    error.textContent = "";
    pinInput.removeAttribute("aria-invalid");
  };
  const syncTotals = () => {
    if (!activeOrder) return;
    const plan = activeOrder.kind === "subscription";
    const delivery = fulfilment() === "delivery";
    const { milk, fee, total } = orderAmounts(activeOrder);
    submit.disabled = quotePending;
    pinField.hidden = !delivery;
    pinInput.disabled = !delivery;
    pinInput.required = delivery;
    feeRow.hidden = !delivery;
    totalRow.hidden = total === null;
    show("milk", milk === null ? "To confirm" : formatTrialPrice(milk));
    show("fee-label", plan ? "Delivery fee included" : "Estimated delivery fee");
    show("fee", quotePending ? "Checking…" : fee === null ? "To confirm on WhatsApp" : formatTrialPrice(fee));
    show("total-label", plan ? "Total every four weeks" : delivery ? "Estimated total" : "Total for milk");
    show("total", total === null ? "" : formatTrialPrice(total));
  };
  const estimate = bindDeliveryEstimate(null, fee => { feePaise = fee; }, validPin, placement);
  const updateQuote = async () => {
    const request = ++revision;
    const pin = pinInput.value.trim();
    quotePending = activeOrder?.kind === "one_off" && fulfilment() === "delivery" && validPin(pin);
    const result = estimate(quotePending ? pin : "");
    syncTotals();
    const outcome = await result;
    if (request !== revision || !quotePending) return;
    quotePending = false;
    syncTotals();
    track("checkout_eligibility", { checkout_result: outcome === "estimated" ? "eligible" : "manual_confirmation" });
  };

  document.addEventListener("hhb-whatsapp-milk-checkout-open", event => {
    const { order, pinCode } = (event as CustomEvent<CheckoutSelection>).detail;
    activeOrder = order;
    form.reset();
    clearError();
    const isPlan = order.kind === "subscription";
    options.hidden = isPlan;
    options.disabled = isPlan;
    pinInput.value = pinCode;
    selection.textContent = isPlan
      ? `${packSize(order)} per delivery · ${subscriptionFrequencies.find(item => item.id === order.frequency)?.label}`
      : `${packSize(order)} × 1`;
    orderForm.hidden = true;
    if (lead) lead.hidden = true;
    panel.hidden = false;
    panel.querySelector("h3")?.focus({ preventScroll: true });
    scrollToSection(orderForm.parentElement ?? panel);
    void updateQuote();
    const pack = packSize(order);
    const { milk } = orderAmounts(order);
    track("begin_checkout", {
      checkout_result: "whatsapp", pack_size: pack, currency: "INR", value: milk === null ? undefined : milk / 100,
      items: [{ item_id: pack === "1 litre" ? "MILK-1L" : "MILK-500", item_name: "Fresh Goat Milk", item_variant: pack,
        quantity: 1, price: milk === null ? undefined : milk / 100 }],
      ...(isPlan ? { subscription_frequency: order.frequency } : {})
    });
  });

  panel.querySelector("[data-checkout-back]")!.addEventListener("click", () => {
    orderPin.value = pinInput.value;
    ++revision;
    void estimate("");
    panel.hidden = true;
    orderForm.hidden = false;
    if (lead) lead.hidden = false;
    orderForm.querySelector<HTMLButtonElement>('button[type="submit"]')?.focus({ preventScroll: true });
    scrollToSection(orderForm.parentElement ?? orderForm);
  });
  pinInput.addEventListener("input", () => { clearError(); void updateQuote(); });
  options.addEventListener("change", () => {
    clearError();
    void updateQuote();
    track("checkout_fulfilment_select", { shipping_tier: fulfilment() });
  });

  form.addEventListener("submit", event => {
    event.preventDefault();
    if (!activeOrder || quotePending) return;
    const order = activeOrder;
    const method = fulfilment();
    const pin = pinInput.value.trim();
    if (method === "delivery" && !validPin(pin)) {
      error.textContent = "Enter a valid delivery PIN code.";
      pinInput.setAttribute("aria-invalid", "true");
      pinInput.focus();
      track("form_validation_error", { form_name: placement, error_type: "invalid_pin" });
      return;
    }

    const isPlan = order.kind === "subscription";
    const pack = packSize(order);
    const { milk, fee, total } = orderAmounts(order);
    const schedule = isPlan ? subscriptionFrequencies.find(option => option.id === order.frequency) : undefined;
    const message = [
      isPlan ? "*New website subscription request*" : "*New website order request*",
      "",
      "*Product:* Fresh goat milk",
      `*Reference:* ${enquiryReference()}`,
      `*Pack:* ${pack}`,
      ...(schedule ? [`*Schedule:* ${schedule.label}, ${schedule.deliveries} deliveries every four weeks`] : ["*Quantity:* 1 pack"]),
      `*Fulfilment:* ${fulfilmentLabel[method]}`,
      method === "delivery" ? `*Delivery PIN:* ${pin}` : `*Collection area:* ${site.collectionArea}`,
      "",
      ...(isPlan ? [`*Four-week total:* ${total === null ? "To confirm" : `${formatTrialPrice(total)} including delivery`}`] : [
        `*${method === "delivery" ? "Milk subtotal" : "Milk total"}:* ${milk === null ? "To confirm" : formatTrialPrice(milk)}`,
        ...(method === "delivery" ? [`*Delivery fee:* ${fee === null ? "To confirm" : `${formatTrialPrice(fee)} estimated`}`] : []),
        ...(method === "delivery" && total !== null ? [`*Estimated total:* ${formatTrialPrice(total)}`] : []),
        ...(method === "courier" ? ["*Porter fee:* Customer pays Porter directly"] : [])
      ]),
      "",
      isPlan ? "Please confirm the plan and first delivery date." : "Please confirm stock, the final total and the handover time."
    ].join("\n");
    const intent = {
      product_id: "fresh-goat-milk", contact_method: "whatsapp", pack_size: pack, shipping_tier: method,
      quote_result: total === null ? "manual_confirmation" : "estimated",
      ...(isPlan ? { subscription_frequency: order.frequency } : {})
    };
    track("whatsapp_click", { ...intent, destination_hostname: "wa.me" });
    track(isPlan ? "subscription_enquiry_handoff" : "order_enquiry_handoff", intent);
    window.location.assign(whatsappUrl(message));
  });
}
