export const trialPacks = [
  { size: "500 ml", price: 265, guide: "First taste" },
  { size: "1 litre", price: 365, guide: "Lower price per litre" }
] as const;

export function trialOrderMessage({ pack, price, pin }: { pack: string; price: string; pin: string }) {
  return [
    "Hello, I’d like to order fresh goat milk.",
    "",
    `Pack: ${pack} × 1`,
    `Listed price: ${price}`,
    `Delivery PIN: ${pin}`,
    "",
    "Please confirm availability, the final total, and delivery or pickup timing."
  ].join("\n");
}

export const trialDelivery = "Delivery may be available in 2–3 hours when milk is in stock and your address is on a route we can serve. We confirm your window before accepting the order.";

export const trialConfirmations = [
  { title: "Batch stock", detail: "Whether milk from the current batch is available." },
  { title: "Pack and quantity", detail: "Which pack size and quantity we can set aside." },
  { title: "Final amount", detail: "What you will pay for the agreed order and fulfilment." },
  { title: "Delivery or pickup", detail: "Which arrangement works for your address." },
  { title: "Handover window", detail: "The date and approximate delivery or pickup time." }
] as const;
