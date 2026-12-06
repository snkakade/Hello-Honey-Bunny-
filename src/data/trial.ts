import { subscriptionDeliveryPaise } from "./deliveryPricing";

export const trialPacks = [
  { size: "500 ml", ml: 500, price: 265 },
  { size: "1 litre", ml: 1000, price: 400 }
] as const;

export const oneOffMilkPrices = trialPacks.map(({ size, price }) => `${size} ₹${price}`).join(" · ");

export const subscriptionSizes = [500, 1000] as const;
export const subscriptionFrequencies = [
  { id: "daily", label: "Daily", deliveries: 28, planCode: "D28" },
  { id: "alternate_days", label: "Alternate days", deliveries: 14, planCode: "A14" },
  { id: "twice_weekly", label: "Twice a week", deliveries: 8, planCode: "W8" }
] as const;

export type SubscriptionSize = (typeof subscriptionSizes)[number];
export type SubscriptionFrequency = (typeof subscriptionFrequencies)[number]["id"];
export type TrialSelection =
  | { kind: "one_off"; size: (typeof trialPacks)[number]["size"] }
  | { kind: "subscription"; sizeMl: SubscriptionSize; frequency: SubscriptionFrequency };

// Approved milk prices in paise per delivery, before delivery fees.
const subscriptionMilkPerDrop = { 500: 23000, 1000: 32000 } as const;

export function subscriptionPlanId(sizeMl: SubscriptionSize, frequency: SubscriptionFrequency) {
  const schedule = subscriptionFrequencies.find(option => option.id === frequency)!;
  return `HHB-${sizeMl}-${schedule.planCode}-V1` as const;
}

// Optional milk price overrides in paise per four-week cycle.
type SubscriptionRates = Partial<Record<SubscriptionSize, Partial<Record<SubscriptionFrequency, number>>>>;
export function subscriptionQuote(sizeMl: SubscriptionSize, frequency: SubscriptionFrequency, rates?: SubscriptionRates) {
  const schedule = subscriptionFrequencies.find(option => option.id === frequency);
  if (!schedule || !subscriptionSizes.includes(sizeMl)) throw new Error("Unknown subscription option");
  const oneOff = trialPacks.find(pack => pack.ml === sizeMl);
  const comparisonPaise = oneOff ? oneOff.price * 100 * schedule.deliveries : null;
  const rate = rates ? rates[sizeMl]?.[frequency] : subscriptionMilkPerDrop[sizeMl] * schedule.deliveries;
  const pricePaise = typeof rate === "number" && Number.isSafeInteger(rate) && rate > 0 ? rate : null;
  const deliveryPaise = schedule.deliveries * subscriptionDeliveryPaise;
  return {
    deliveries: schedule.deliveries,
    pricePaise,
    deliveryPaise,
    totalPaise: pricePaise === null ? null : pricePaise + deliveryPaise,
    comparisonPaise,
    savingsPaise: pricePaise !== null && comparisonPaise !== null && pricePaise < comparisonPaise
      ? comparisonPaise - pricePaise
      : null
  };
}

const rupees = new Intl.NumberFormat("en-IN", {
  style: "currency", currency: "INR", minimumFractionDigits: 0, maximumFractionDigits: 2
});

const rupeesWithPaise = new Intl.NumberFormat("en-IN", {
  style: "currency", currency: "INR", minimumFractionDigits: 2, maximumFractionDigits: 2
});

export function formatTrialPrice(paise: number) {
  return (paise % 100 === 0 ? rupees : rupeesWithPaise).format(paise / 100);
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
    `Plan price: ${quote.totalPaise === null ? "Please confirm" : `${formatTrialPrice(quote.totalPaise)} including ${formatTrialPrice(quote.deliveryPaise)} delivery`}`,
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

const dayMs = 86_400_000;
const indiaOffsetMs = 19_800_000;

export function trialDeliveryWindow(now: Date) {
  const localTime = now.getTime() + indiaOffsetMs;
  const localHour = Math.floor(localTime % dayMs / 3_600_000);
  const sameDay = localHour < 20;
  const serviceDay = new Date(now.getTime() + (sameDay ? 0 : dayMs));
  return { sameDay, daytime: localHour >= 8 && sameDay, serviceDate: new Date(serviceDay.getTime() + indiaOffsetMs).toISOString().slice(0, 10) };
}

export function trialDeliveryEstimate(now: Date) {
  const { sameDay, daytime } = trialDeliveryWindow(now);
  if (daytime) return "Estimated within 2 hours of payment, subject to stock.";
  return sameDay ? "Estimated later today. We’ll confirm your window." : "Estimated tomorrow.";
}

export function trialCollectionEstimate(now: Date) {
  const { daytime, sameDay } = trialDeliveryWindow(now);
  return daytime || !sameDay ? "until midnight" : "";
}

export const trialConfirmations = [
  { title: "Batch stock", detail: "Whether milk from the current batch is available." },
  { title: "Pack and quantity", detail: "Which pack size and quantity we can set aside." },
  { title: "Final amount", detail: "What you will pay for the agreed order and fulfilment." },
  { title: "Delivery or pickup", detail: "Which arrangement works for your address." },
  { title: "Handover window", detail: "The date and approximate delivery or pickup time." }
] as const;
