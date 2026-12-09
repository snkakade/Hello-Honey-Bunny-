export function indianMobile(value: string) {
  const digits = value.trim().replace(/[\s()-]/g, "");
  return /^(?:(?:\+91|0091|91))?([6-9]\d{9})$/.exec(digits)?.[1];
}
