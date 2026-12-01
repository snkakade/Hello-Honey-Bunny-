import { pinPattern } from "../../src/server/commerce/pricing";
import { readPricing, type PricingEnv } from "../../src/server/commerce/sheets";

export async function onRequestGet({ request, env }: { request: Request; env: PricingEnv }) {
  const pin = new URL(request.url).searchParams.get("pin") ?? "";
  if (!pinPattern.test(pin)) return Response.json({ feePaise: null }, { status: 400 });
  try {
    const pricing = await readPricing(env, true);
    return Response.json({ feePaise: pricing.fees.get(pin) ?? null }, { headers: { "Cache-Control": "no-store" } });
  } catch {
    return Response.json({ feePaise: null }, { status: 503 });
  }
}
