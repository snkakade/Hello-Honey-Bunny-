export const trialPacks = [
  { size: "500 ml", ml: 500, price: 265, guide: "First taste" },
  { size: "1 litre", ml: 1000, price: 365, guide: "Lower price per litre" }
] as const;

export const subscriptionSizes = [250, 500, 1000] as const;
export const subscriptionFrequencies = [
  { id: "daily", label: "Daily", deliveries: 28 },
  { id: "alternate_days", label: "Alternate days", deliveries: 14 }
] as const;

export type SubscriptionSize = (typeof subscriptionSizes)[number];
export type SubscriptionFrequency = (typeof subscriptionFrequencies)[number]["id"];
export type TrialSelection =
  | { kind: "one_off"; size: (typeof trialPacks)[number]["size"] }
  | { kind: "subscription"; sizeMl: SubscriptionSize; frequency: SubscriptionFrequency };

// Approved prices are entered in paise per four-week cycle.
type SubscriptionRates = Partial<Record<SubscriptionSize, Partial<Record<SubscriptionFrequency, number>>>>;
const subscriptionRates: SubscriptionRates = {};

export function subscriptionQuote(sizeMl: SubscriptionSize, frequency: SubscriptionFrequency, rates = subscriptionRates) {
  const schedule = subscriptionFrequencies.find(option => option.id === frequency);
  if (!schedule || !subscriptionSizes.includes(sizeMl)) throw new Error("Unknown subscription option");
  const oneOff = trialPacks.find(pack => pack.ml === sizeMl);
  const comparisonPaise = oneOff ? oneOff.price * 100 * schedule.deliveries : null;
  const rate = rates[sizeMl]?.[frequency];
  const pricePaise = typeof rate === "number" && Number.isSafeInteger(rate) && rate > 0 ? rate : null;
  return {
    deliveries: schedule.deliveries,
    pricePaise,
    comparisonPaise,
    savingsPaise: pricePaise !== null && comparisonPaise !== null && pricePaise < comparisonPaise
      ? comparisonPaise - pricePaise
      : null
  };
}

const rupees = new Intl.NumberFormat("en-IN", {
  style: "currency", currency: "INR", minimumFractionDigits: 0, maximumFractionDigits: 2
});

export function formatTrialPrice(paise: number) {
  return rupees.format(paise / 100);
}

export function trialCheckoutMessage(selection: TrialSelection, pin: string) {
  if (selection.kind === "one_off") {
    const pack = trialPacks.find(pack => pack.size === selection.size);
    if (!pack) throw new Error("Unknown pack size");
    return trialOrderMessage({ pack: pack.size, price: formatTrialPrice(pack.price * 100), pin });
  }

  const { sizeMl, frequency } = selection;
  const quote = subscriptionQuote(sizeMl, frequency);
  const frequencyLabel = subscriptionFrequencies.find(option => option.id === frequency)?.label;
  return [
    "Hello, I’d like to enquire about a fresh goat milk subscription.",
    "",
    `Pack per delivery: ${sizeMl.toLocaleString("en-IN")} ml`,
    `Frequency: ${frequencyLabel}`,
    `Four-week plan: ${quote.deliveries} deliveries, subject to route confirmation`,
    `Plan price: ${quote.pricePaise === null ? "Please confirm" : formatTrialPrice(quote.pricePaise)}`,
    `Delivery PIN: ${pin}`,
    "",
    "Please confirm availability, the delivery schedule, final total and subscription terms."
  ].join("\n");
}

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
