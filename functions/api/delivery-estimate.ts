import { possibleDeliveryCorridors } from "../../src/data/deliveryPins";
import { oneOffDeliveryPaise } from "../../src/server/delivery";

type Context = {
  request: Request;
  env: { GOOGLE_ROUTES_API_KEY?: string; DELIVERY_ORIGIN_PLACE_ID?: string };
};

export async function onRequestGet({ request, env }: Context) {
  const pin = new URL(request.url).searchParams.get("pin") ?? "";
  if (!/^[1-9][0-9]{5}$/.test(pin) || (!pin.startsWith("411") && !possibleDeliveryCorridors(pin).length)) {
    return Response.json({ feePaise: null }, { status: 400 });
  }
  if (!env.GOOGLE_ROUTES_API_KEY || !env.DELIVERY_ORIGIN_PLACE_ID) {
    return Response.json({ feePaise: null }, { status: 503 });
  }

  try {
    const response = await fetch("https://routes.googleapis.com/directions/v2:computeRoutes", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Goog-Api-Key": env.GOOGLE_ROUTES_API_KEY,
        "X-Goog-FieldMask": "routes.distanceMeters"
      },
      body: JSON.stringify({
        origin: { placeId: env.DELIVERY_ORIGIN_PLACE_ID },
        destination: { address: `${pin}, Maharashtra, India` },
        travelMode: "TWO_WHEELER"
      }),
      signal: AbortSignal.timeout(5000)
    });
    if (response.ok) {
      const data = await response.json() as { routes?: { distanceMeters?: number }[] };
      const metres = data.routes?.[0]?.distanceMeters;
      if (typeof metres === "number") {
        return Response.json({ feePaise: oneOffDeliveryPaise(metres) });
      }
    }
  } catch {
    // Keep the WhatsApp handoff available when an estimate cannot be returned.
  }
  return Response.json({ feePaise: null }, { status: 503 });
}
