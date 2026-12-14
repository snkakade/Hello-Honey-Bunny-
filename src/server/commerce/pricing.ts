import { subscriptionFrequencies, subscriptionPlanId, subscriptionSizes } from "../../data/trial";

export const productIds = ["MILK-500", "MILK-1L"] as const;
export type ProductId = typeof productIds[number];
export const pinPattern = /^[1-9][0-9]{5}$/;

type Row = unknown[];
export function toPaise(value: unknown) {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) throw new Error("Invalid INR amount");
  const match = /^(\d+)(?:\.(\d{1,2}))?$/.exec(String(value));
  if (!match) throw new Error("Invalid INR precision");
  const paise = Number(match[1]) * 100 + Number((match[2] ?? "").padEnd(2, "0"));
  if (!Number.isSafeInteger(paise)) throw new Error("Invalid INR amount");
  return paise;
}

export function parsePricing(rows: Row[], exportRows: Row[]) {
  if (rows[0]?.slice(0, 5).join("|") !== "Product|Pack|One-off pack price (₹)|Subscription milk/drop (₹)|Subscription delivery/drop (₹)" ||
    rows[4]?.join("|") !== "Subscription frequency|Deliveries / 4 weeks" ||
    rows[8]?.join("|") !== "Pack|Frequency|Deliveries|Milk / drop (₹)|Delivery / drop (₹)|Milk total (₹)|Delivery total (₹)|Four-week total (₹)" ||
    rows[5]?.join("|") !== "Daily|28" || rows[6]?.join("|") !== "Alternate days|14" ||
    exportRows[0]?.join("|") !== "pin_code|delivery_fee_inr") throw new Error("Invalid pricing sheet schema");
  const packs = ["500 ml", "1 litre"];
  const products = productIds.map((id, index) => {
    const row = rows[index + 1];
    if (row?.[0] !== "Fresh goat milk" || row[1] !== packs[index]) throw new Error("Invalid product row");
    return { id, label: row[1], unitPaise: toPaise(row[2]), milkPerDrop: toPaise(row[3]), deliveryPerDrop: toPaise(row[4]) };
  });
  const plans = subscriptionSizes.flatMap((size, index) => subscriptionFrequencies.map((schedule, scheduleIndex) => {
    const product = products[index];
    const { id: frequency, deliveries: drops, label } = schedule;
    const amountPaise = drops * (product.milkPerDrop + product.deliveryPerDrop);
    if (frequency !== "twice_weekly") {
      const row = rows[9 + index * 2 + scheduleIndex];
      if (row?.[0] !== product.label || row[1] !== label || row[2] !== drops ||
        toPaise(row[3]) !== product.milkPerDrop || toPaise(row[4]) !== product.deliveryPerDrop ||
        toPaise(row[5]) !== drops * product.milkPerDrop || toPaise(row[6]) !== drops * product.deliveryPerDrop ||
        toPaise(row[7]) !== amountPaise) throw new Error("Invalid subscription totals");
    }
    return { id: subscriptionPlanId(size, frequency), productId: product.id, frequency, drops, amountPaise };
  }));
  const fees = new Map<string, number>();
  for (const [rawPin, fee] of exportRows.slice(1)) {
    if (rawPin === undefined && fee === undefined) continue;
    const pin = String(rawPin);
    if (!pinPattern.test(pin) || fees.has(pin)) throw new Error("Invalid or duplicate approved PIN");
    fees.set(pin, toPaise(fee));
  }
  return { products, plans, fees };
}

export function calculateQuote(pricing: ReturnType<typeof parsePricing>, pin: string, items: unknown, collection = false) {
  const deliveryFeePaise = collection ? 0 : pricing.fees.get(pin);
  if ((!collection && !pinPattern.test(pin)) || deliveryFeePaise === undefined) return null;
  if (!Array.isArray(items) || items.length === 0 || items.length > productIds.length) throw new Error("Invalid basket");
  const seen = new Set<string>();
  const lines = items.map(item => {
    const product = pricing.products.find(candidate => candidate.id === item?.productId);
    if (!product || seen.has(product.id) || !Number.isInteger(item?.quantity) || item.quantity < 1 || item.quantity > 24) throw new Error("Invalid basket item");
    seen.add(product.id);
    return { productId: product.id, quantity: item.quantity as number, unitPricePaise: product.unitPaise, lineTotalPaise: product.unitPaise * item.quantity };
  });
  const subtotalPaise = lines.reduce((sum, line) => sum + line.lineTotalPaise, 0);
  const totalPaise = subtotalPaise + deliveryFeePaise;
  if (!Number.isSafeInteger(totalPaise)) throw new Error("Invalid order total");
  return { currency: "INR", items: lines, subtotalPaise, deliveryFeePaise, totalPaise, requiresConfirmation: true };
}
