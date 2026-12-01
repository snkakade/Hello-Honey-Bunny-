import { readFile } from "node:fs/promises";

const config = [
  ["HHB-500-D28-V1", "500 ml daily", 686000],
  ["HHB-500-A14-V1", "500 ml alternate days", 343000],
  ["HHB-1000-D28-V1", "1 litre daily", 938000],
  ["HHB-1000-A14-V1", "1 litre alternate days", 469000]
];
const cwd = new URL("../", import.meta.url);
const example = await readFile(new URL("tests/fixtures/commerce-pricing.json", cwd), "utf8");
const expected = JSON.parse(example).pricing.slice(9, 13);
if (expected.some((row, i) => row[7] * 100 !== config[i][2])) throw new Error("Approved plan values disagree");

const plans = config.map(([code, label, amount]) => ({
  code, payload: { period: "weekly", interval: 4, item: { name: `Fresh Goat Milk · ${label} · ${code}`, amount, currency: "INR" }, notes: { hhb_plan_code: code } }
}));

if (!process.argv.includes("--create-test")) {
  process.stdout.write(JSON.stringify(plans, null, 2) + "\n");
} else {
  const { RAZORPAY_MODE, RAZORPAY_TEST_KEY_ID, RAZORPAY_TEST_KEY_SECRET } = process.env;
  if (RAZORPAY_MODE !== "test" || !RAZORPAY_TEST_KEY_ID?.startsWith("rzp_test_") || !RAZORPAY_TEST_KEY_SECRET) {
    throw new Error("Test mode and Razorpay Test credentials are required");
  }
  const call = async (path, payload) => {
    const response = await fetch(`https://api.razorpay.com/v1/${path}`, {
      method: payload ? "POST" : "GET", body: payload ? JSON.stringify(payload) : undefined,
      headers: { Authorization: `Basic ${Buffer.from(`${RAZORPAY_TEST_KEY_ID}:${RAZORPAY_TEST_KEY_SECRET}`).toString("base64")}`, "Content-Type": "application/json" },
      signal: AbortSignal.timeout(10000)
    });
    if (!response.ok) throw new Error(`Razorpay request failed (${response.status}). Check the dashboard before retrying.`);
    return response.json();
  };
  const existing = [];
  for (let skip = 0; ; skip += 100) {
    const page = await call(`plans?count=100&skip=${skip}`);
    if (!Array.isArray(page.items)) throw new Error("Invalid plan listing response");
    existing.push(...page.items);
    if (page.items.length < 100) break;
  }
  for (const { code, payload } of plans) {
    const matches = existing.filter(plan => plan.notes?.hhb_plan_code === code || plan.item?.name === payload.item.name);
    if (matches.length > 1) throw new Error(`Duplicate Test plans for ${code}`);
    const plan = matches[0] ?? await call("plans", payload);
    if (!/^plan_[a-zA-Z0-9]+$/.test(plan.id) || plan.period !== "weekly" || plan.interval !== 4 ||
      plan.item.amount !== payload.item.amount || plan.item.currency !== "INR") throw new Error(`Test plan mismatch for ${code}`);
    process.stdout.write(`${code} ${plan.id} ${plan.item.amount} paise\n`);
  }
}
