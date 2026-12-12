export function enquiryReference() {
  return `HHB-${crypto.randomUUID().slice(0, 12).replace("-", "").toUpperCase()}`;
}
