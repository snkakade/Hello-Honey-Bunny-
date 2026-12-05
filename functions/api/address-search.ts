type Env = { GOOGLE_MAPS_BROWSER_KEY?: string };

export function onRequestGet({ env }: { env: Env }) {
  const key = env.GOOGLE_MAPS_BROWSER_KEY;
  return Response.json({
    key: key && /^AIza[\w-]{30,50}$/.test(key) ? key : null
  }, { headers: { "Cache-Control": "no-store" } });
}
