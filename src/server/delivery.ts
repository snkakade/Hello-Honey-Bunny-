import { extraKilometrePaise, includedDistanceMetres, oneOffBasePaise, secondTierDistanceMetres, secondTierPaise } from "../data/deliveryPricing";

export function oneOffDeliveryPaise(distanceMetres: number) {
  if (!Number.isSafeInteger(distanceMetres) || distanceMetres < 0) {
    throw new Error("Route distance must be a non-negative integer in metres");
  }

  if (distanceMetres <= includedDistanceMetres) return oneOffBasePaise;
  return secondTierPaise + Math.round(Math.max(0, distanceMetres - secondTierDistanceMetres) * extraKilometrePaise / 1000);
}
