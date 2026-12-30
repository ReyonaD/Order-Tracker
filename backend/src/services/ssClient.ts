// ShipStation API v1 client for the Shopify-orders account (keys SS_SHOPIFY_API_KEY /
// SS_SHOPIFY_API_SECRET). Used read-only by the label-price feed and, for one field of one
// order at a time, by the ship-from writer (services/shipFrom.ts).
//
// SS_API_BASE exists for the rehearsal and the tests only: it may point at a stand-in on
// this machine and nowhere else — any other value is ignored, so a wrong setting can never
// send the account's orders to another host.
const REAL = "https://ssapi.shipstation.com";
export function ssBase(): string {
  const b = (process.env.SS_API_BASE || "").trim().replace(/\/$/, "");
  return /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(b) ? b : REAL;
}
export const ssIsStandIn = () => ssBase() !== REAL;
export const ssConfigured = () => !!(process.env.SS_SHOPIFY_API_KEY && process.env.SS_SHOPIFY_API_SECRET);

export class SsError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

/** One call. Waits out a 429 (40 requests a minute per key pair) up to three times. */
export async function ssCall<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
  if (!ssConfigured()) throw new SsError(0, "ShipStation keys are not set on this server");
  const auth = Buffer.from(`${process.env.SS_SHOPIFY_API_KEY}:${process.env.SS_SHOPIFY_API_SECRET}`).toString("base64");
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(`${ssBase()}${path}`, {
      method,
      headers: { Authorization: `Basic ${auth}`, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });
    if (res.status === 429 && attempt < 3) {
      const wait = Math.min(65, Number(res.headers.get("x-rate-limit-reset") || 30) + 1);
      await new Promise((r) => setTimeout(r, wait * (ssIsStandIn() ? 10 : 1000)));
      continue;
    }
    if (!res.ok) throw new SsError(res.status, `ShipStation ${res.status}: ${(await res.text()).slice(0, 200)}`);
    return (await res.json()) as T;
  }
}
