import { extraKilometrePaise, includedDistanceMetres, oneOffBasePaise } from "../data/deliveryPricing";

export function oneOffDeliveryPaise(distanceMetres: number) {
  if (!Number.isSafeInteger(distanceMetres) || distanceMetres < 0) {
    throw new Error("Route distance must be a non-negative integer in metres");
  }

  // Charge by actual distance beyond the first kilometre, rounded to the nearest paise.
  return oneOffBasePaise + Math.round(Math.max(0, distanceMetres - includedDistanceMetres) * extraKilometrePaise / 1000);
}
