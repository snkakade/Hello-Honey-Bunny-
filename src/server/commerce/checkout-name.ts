const namePattern = /^[\p{L}\p{M}][\p{L}\p{M} .'’–-]*$/u;

export function checkoutName(body: Record<string, unknown>) {
  if (body.firstName === undefined && body.lastName === undefined) {
    // A cached checkout can still submit the single name field from the previous release.
    const name = typeof body.name === "string" ? body.name.trim() : "";
    return name.length >= 2 && name.length <= 100 && namePattern.test(name) ? { name } : null;
  }
  const firstName = typeof body.firstName === "string" ? body.firstName.trim() : "";
  const lastName = typeof body.lastName === "string" ? body.lastName.trim() : "";
  if (firstName.length > 60 || lastName.length > 60 || !namePattern.test(firstName) || !namePattern.test(lastName)) return null;
  return { firstName, lastName, name: `${firstName} ${lastName}` };
}
