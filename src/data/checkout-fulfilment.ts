export const fulfilmentMethods = ["delivery", "pickup", "courier"] as const;
export type FulfilmentMethod = typeof fulfilmentMethods[number];
export const isFulfilmentMethod = (value: unknown): value is FulfilmentMethod =>
  fulfilmentMethods.some(method => method === value);
