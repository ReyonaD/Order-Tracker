// Where a print file belongs in the new Dropbox tree (docs/routing-plan.md §3.2):
//   /PRODUCTION/1-DTF/<Cheetah|Dallas|Detroit|Houston|Mesquite|Nashville>/<GLITTER|GLOW|PICKUP|SHIPPING|UV>
// The office comes from the order (pickup point table, or the routing engine for shipping
// orders); the type folder from the file name (glitter / glow / UV) or else from the order
// being pickup or shipping. Pure: no database. Nothing moves files yet — this is the rule
// the distributor will follow, checked against today's hand-made folders in shadow.
import type { Office } from "./labelPrices";

export type OfficeFolder = "Cheetah" | "Dallas" | "Detroit" | "Houston" | "Mesquite" | "Nashville";
export type TypeFolder = "GLITTER" | "GLOW" | "PICKUP" | "SHIPPING" | "UV";
export const OFFICE_FOLDERS: OfficeFolder[] = ["Cheetah", "Dallas", "Detroit", "Houston", "Mesquite", "Nashville"];
/** The label origin (engine office) a print center belongs to. */
export const centerGroup = (c: OfficeFolder): Office => (c === "Detroit" ? "DETROIT" : c === "Nashville" ? "NASHVILLE" : "TEXAS");

// Pickup point (store + shipping label as Order Tracker shows it) → the office that prints
// it today. Pickups are never routed; this table is today's practice written down (§2.6, §2.7).
const PICKUP_OFFICE: Record<string, OfficeFolder> = {
  "CHEETAH|Pick-up": "Cheetah",
  "PROMO|Pickup": "Dallas",
  "PROMO|Plano Pickup": "Dallas",
  "PROMO|Mesquite Pickup": "Mesquite",
  "PROMO|Houston Pickup": "Houston",
  "PICASSO|Detroit Pick-up": "Detroit",
  "PICASSO|Pick-up": "Dallas",
  "INDIANA|Pick-up": "Dallas",
  "BOSTONIAN|Pick-up": "Dallas",
  "GANGROLL|Pick-up": "Dallas",
  "MISSOURI|Pick-up": "Mesquite",
  "MUSICCITY|Pick-up": "Nashville",
};
export const pickupOffice = (storeCode: string, displayShippingMethod: string | null): OfficeFolder | null =>
  PICKUP_OFFICE[`${storeCode}|${(displayShippingMethod ?? "").trim()}`] ?? null;

/** The folder of an engine office for a store's shipping orders: Texas is Dallas, except the Cheetah store. */
export const shippingFolder = (storeCode: string, office: Office): OfficeFolder =>
  office === "DETROIT" ? "Detroit" : office === "NASHVILLE" ? "Nashville" : storeCode === "CHEETAH" ? "Cheetah" : "Dallas";

export interface FolderOrder {
  storeCode: string;
  isPickup: boolean;
  displayShippingMethod: string | null;
  tshirt: boolean;
  office: Office | null; // shipping orders: the engine's office, or the store's home office when it did not decide
  center?: OfficeFolder | null; // a dispatcher sent the order to this print center by hand: it wins over every rule below
}
export interface Placement { office: OfficeFolder | null; kind: "PICKUP" | "SHIPPING"; why: string }

export function orderPlacement(o: FolderOrder): Placement {
  const kind = o.isPickup ? "PICKUP" : "SHIPPING";
  if (o.center) return { office: o.center, kind, why: "moved by the dispatcher" };
  const own = o.isPickup ? pickupOffice(o.storeCode, o.displayShippingMethod) : null;
  // Garments are printed in Dallas — except the Cheetah store's and Promo Mesquite pickup's (K4).
  if (o.tshirt) {
    if (o.storeCode === "CHEETAH") return { office: "Cheetah", kind, why: "garment, Cheetah store" };
    if (o.isPickup && own === "Mesquite" && o.storeCode === "PROMO") return { office: "Mesquite", kind, why: "garment, Promo Mesquite pickup" };
    return { office: "Dallas", kind, why: "garment" };
  }
  if (o.isPickup) return own ? { office: own, kind, why: "pickup point" } : { office: null, kind, why: `pickup point not in the table: ${o.storeCode} "${o.displayShippingMethod ?? ""}"` };
  if (!o.office) return { office: null, kind, why: "no office for this shipping order" };
  return { office: shippingFolder(o.storeCode, o.office), kind, why: "shipping" };
}

/**
 * Glitter / glow / UV from the file name (designers start the name with it; "with glitter"
 * inside a note does not count). Null = an ordinary DTF sheet. Must stay in step with
 * DTF Monitor's sheet_names.py when the distributor is built there.
 */
export function fileType(name: string): "GLITTER" | "GLOW" | "UV" | null {
  const u = name.toUpperCase().replace(/^[+#\s\d-]*?(?=[A-Z])/, ""); // urgent marks and download numbers in front
  const head = u.split("(")[0];
  const note = (w: string) => new RegExp(`(WITH|THERE IS|ADD)\\s+${w}`).test(head);
  if (/\bGLITTER\b/.test(head) && !note("GLITTER")) return "GLITTER";
  if (/\bGLOW\b/.test(head) && !note("GLOW")) return "GLOW";
  if (/^(REPRINT\s*-?\s*)?UV\b/.test(u) || (/(^|-\s*)UV\s*-/.test(head) && !note("UV"))) return "UV";
  return null;
}

/** "Detroit/SHIPPING", "Dallas/UV" … or null when the order cannot be placed. */
export function targetFolder(o: FolderOrder, fileName: string): { path: string | null; office: OfficeFolder | null; type: TypeFolder; why: string } {
  const p = orderPlacement(o);
  const type: TypeFolder = fileType(fileName) ?? p.kind;
  return { path: p.office ? `${p.office}/${type}` : null, office: p.office, type, why: p.why };
}
