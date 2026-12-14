export default {
  async scheduled(_controller, env) {
    const response = await fetch("https://hellohoneybunny.com/api/maintenance/checkout", {
      method: "POST",
      headers: { Authorization: `Bearer ${env.CHECKOUT_MAINTENANCE_TOKEN}` },
      signal: AbortSignal.timeout(45000)
    });
    if (!response.ok) throw new Error(`Checkout maintenance request failed (${response.status})`);
    const { stock, conversions, operations } = await response.json();
    console.info("Checkout maintenance", { stock, conversions, operations });
  }
};
