// Shipping zone between two US ZIP codes, as a distance band. Carriers price by zone
// (2 = next door … 8 = coast to coast) and their zone charts follow distance from the
// origin; the real charts are not freely downloadable, so the zone is approximated from
// the distance between ZIP-prefix (first 3 digits) centroids (US Census ZCTA gazetteer).
// Good enough for a price table that is built from paid labels with the same function.
import centroids from "../config/zip3Centroids.json";

const C = centroids as unknown as Record<string, [number, number]>;

// Not part of the contiguous US: priced on separate charts, never routed by price.
const NON_CONTIGUOUS = /^(00[6-9]|96[7-9]|99[5-9]|09[0-8]|340|96[2-6])/;

/** First five digits of a ZIP ("48150-1234" → "48150"); null when it is not a US ZIP. */
export function cleanZip(zip: string | null | undefined): string | null {
  const m = String(zip ?? "").trim().match(/^(\d{5})(?:[-\s]?\d{4})?$/);
  return m ? m[1] : null;
}

export function zipMiles(fromZip: string, toZip: string): number | null {
  const a = C[fromZip.slice(0, 3)];
  const b = C[toZip.slice(0, 3)];
  if (!a || !b) return null;
  const rad = Math.PI / 180;
  const dLat = (b[0] - a[0]) * rad;
  const dLon = (b[1] - a[1]) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a[0] * rad) * Math.cos(b[0] * rad) * Math.sin(dLon / 2) ** 2;
  return 3958.8 * 2 * Math.asin(Math.sqrt(h));
}

// Upper edge (miles) of zones 2..7; farther is zone 8.
const BANDS = [150, 300, 600, 1000, 1400, 1800];

/** Zone 2..8, or null when either ZIP is unknown or outside the contiguous US. */
export function zoneOf(fromZip: string | null | undefined, toZip: string | null | undefined): number | null {
  const f = cleanZip(fromZip);
  const t = cleanZip(toZip);
  if (!f || !t || NON_CONTIGUOUS.test(f) || NON_CONTIGUOUS.test(t)) return null;
  const mi = zipMiles(f, t);
  if (mi == null) return null;
  const i = BANDS.findIndex((edge) => mi <= edge);
  return i === -1 ? 8 : i + 2;
}
