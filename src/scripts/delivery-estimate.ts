import { possibleDeliveryCorridors } from "../data/deliveryPins";
import { oneOffBasePaise } from "../data/deliveryPricing";
import { formatTrialPrice } from "../data/trial";

export function canEstimateDelivery(pin: string) {
  return /^[1-9][0-9]{5}$/.test(pin) && (pin.startsWith("411") || possibleDeliveryCorridors(pin).length > 0);
}

export function bindDeliveryEstimate(output: HTMLElement, onFee: (feePaise: number | null) => void, acceptsPin = canEstimateDelivery) {
  let request: AbortController | undefined;
  const report = (result: string) => Reflect.get(window, "hhbTrack")?.("delivery_quote_result", {
    placement: output.id === "trial-delivery-fee" ? "trial_order" : "batch_request", quote_result: result
  });
  return async (pin: string) => {
    request?.abort();
    onFee(null);
    output.hidden = !acceptsPin(pin);
    output.textContent = "";
    if (output.hidden) return;

    const controller = new AbortController();
    request = controller;
    output.textContent = "Checking estimated delivery fee…";
    try {
      const response = await fetch(`/api/delivery-estimate?pin=${pin}`, { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(6000)]) });
      if (response.ok) {
        const { feePaise } = await response.json();
        if (controller.signal.aborted) return;
        if (Number.isSafeInteger(feePaise) && feePaise >= oneOffBasePaise) {
          const estimate = `Estimated delivery to ${pin}: ${formatTrialPrice(feePaise)}.`;
          output.textContent = output.id === "trial-delivery-fee" ? estimate : `${estimate} Final fee confirmed on WhatsApp.`;
          onFee(feePaise);
          report("estimated");
          return;
        }
      }
    } catch {
      // The enquiry remains available if a route estimate cannot be fetched.
    }
    if (!controller.signal.aborted) {
      output.textContent = "Delivery fee confirmed on WhatsApp.";
      report("manual_confirmation");
    }
  };
}
