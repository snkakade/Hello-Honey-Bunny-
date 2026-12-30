import { possibleDeliveryCorridors } from "../data/deliveryPins";
import { oneOffBasePaise } from "../data/deliveryPricing";
import { formatTrialPrice } from "../data/trial";

export function canEstimateDelivery(pin: string) {
  return /^[1-9][0-9]{5}$/.test(pin) && (pin.startsWith("411") || possibleDeliveryCorridors(pin).length > 0);
}

export function bindDeliveryEstimate(output: HTMLElement | null, onFee: (feePaise: number | null) => void, acceptsPin = canEstimateDelivery, placement = output ? "batch_request" : "trial_order") {
  let request: AbortController | undefined;
  const report = (result: string) => Reflect.get(window, "hhbTrack")?.("delivery_quote_result", {
    placement, quote_result: result
  });
  return async (pin: string) => {
    request?.abort();
    onFee(null);
    const eligible = acceptsPin(pin);
    if (output) {
      output.hidden = !eligible;
      output.textContent = eligible ? "Checking estimated delivery fee…" : "";
    }
    if (!eligible) return "idle";

    const controller = new AbortController();
    request = controller;
    let availability: "unlisted" | "unavailable" = "unavailable";
    try {
      const response = await fetch(`/api/delivery-estimate?pin=${pin}`, { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(6000)]) });
      if (response.ok) {
        const { feePaise } = await response.json();
        if (controller.signal.aborted) return "idle";
        if (feePaise === null) availability = "unlisted";
        if (Number.isSafeInteger(feePaise) && feePaise >= oneOffBasePaise) {
          if (output) output.textContent = `Estimated delivery to ${pin}: ${formatTrialPrice(feePaise)}. Final fee confirmed on WhatsApp.`;
          onFee(feePaise);
          report("estimated");
          return "estimated";
        }
      }
    } catch {
      // The enquiry remains available if a route estimate cannot be fetched.
    }
    if (!controller.signal.aborted) {
      if (output) output.textContent = "Delivery fee confirmed on WhatsApp.";
      report("manual_confirmation");
    }
    return controller.signal.aborted ? "idle" : availability;
  };
}
