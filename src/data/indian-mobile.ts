export function indianMobile(value: string) {
  // Pasted phone numbers can include invisible formatting marks from messaging apps.
  const digits = value.normalize("NFKC").replace(/[\s().\p{Cf}-]/gu, "");
  return /^(?:(?:\+91|0091|91))?([6-9]\d{9})$/.exec(digits)?.[1];
}
