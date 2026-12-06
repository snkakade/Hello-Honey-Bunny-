import type { SubscriptionFrequency } from "../../data/trial";

const daySeconds = 86400;

export function cycleDates(start: string, frequency: SubscriptionFrequency) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(start)) throw new Error("Invalid cycle start date");
  const first = Date.parse(`${start}T00:00:00Z`) / 1000;
  const dateAt = (offset: number) => new Date((first + offset * daySeconds) * 1000).toISOString().slice(0, 10);
  if (!Number.isFinite(first) || dateAt(0) !== start) throw new Error("Invalid cycle start date");
  if (frequency === "twice_weekly") {
    const offsets = [0, 3, 7, 10, 14, 17, 21, 24];
    return { start, endExclusive: dateAt(28), dates: offsets.map(dateAt) };
  }
  const interval = frequency === "daily" ? 1 : 2;
  return { start, endExclusive: dateAt(28), dates: Array.from({ length: 28 / interval }, (_, index) => dateAt(index * interval)) };
}

export function fullDeliveryAddress(house: unknown, address: unknown) {
  if (typeof house !== "string" || typeof address !== "string") return null;
  const unit = house.trim();
  const street = address.trim();
  if (!unit || unit.length > 80 || street.length < 8 || street.length > 280) return null;
  return `${unit}, ${street}`;
}
