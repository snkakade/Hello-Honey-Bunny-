export const trialPacks = [
  { size: "500 ml", price: 265 },
  { size: "1 litre", price: 365 }
] as const;

export const trialDelivery = "Delivery may be available in 2–3 hours when milk is in stock and your address is on a route we can serve. We confirm your window before accepting the order.";

export const trialConfirmations = [
  { title: "Batch stock", detail: "Whether milk from the current batch is available." },
  { title: "Pack and quantity", detail: "Which pack size and quantity we can set aside." },
  { title: "Final amount", detail: "What you will pay for the agreed order and fulfilment." },
  { title: "Delivery or pickup", detail: "Which arrangement works for your address." },
  { title: "Handover window", detail: "The date and approximate delivery or pickup time." }
] as const;
