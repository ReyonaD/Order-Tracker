// Paid shipping labels → LabelPrice. The routing engine's price table (rule K7, "cheapest
// office") is built from what was really paid, and keeps following price changes because
// every new label lands here:
//   - Detroit / Nashville labels: the Shopify-orders ShipStation account (API v1, read-only)
//   - Texas labels: Shopify Shipping label costs, read per store with ShopifyQL (read_reports)
// Read-only on both services. Nothing here buys or changes a label.
import { DateTime } from "luxon";
import { prisma } from "../db";
import { ssCall, ssConfigured } from "./ssClient";
import { cleanZip, zoneOf } from "./zones";

export type Office = "TEXAS" | "DETROIT" | "NASHVILLE";
export type Service = "ground" | "2day" | "nextday" | "other";

export const OFFICE_ORIGIN: Record<Office, string> = { TEXAS: "75081", DETROIT: "48150", NASHVILLE: "37210" };
// Where a store's own Shopify Shipping labels start from (their ShipStation ship-from ZIPs).
const STORE_ORIGIN: Record<string, string> = { CHEETAH: "76111", GANGROLL: "76012" };
export const storeOrigin = (storeCode: string) => STORE_ORIGIN[storeCode] ?? OFFICE_ORIGIN.TEXAS;

/**
 * Carrier service name → the service class we price. Understands ShipStation codes
 * ("ups_2nd_day_air"), Shopify label names ("UPS 2nd Day Air®") and the stores' checkout
 * titles ("UPS® Ground - (Next-Day Ship Out) (2-5 Day Delivery)"). Anything priced on its
 * own terms (Saver, SurePost, Saturday delivery, other carriers) is "other" = not priced.
 */
export function normService(raw: string | null | undefined): Service {
  const s = String(raw ?? "").toLowerCase().replace(/[®™]/g, "").replace(/_/g, " ").trim();
  if (/saver|surepost|saturday|early|sunday|usps|advantage|priority mail|first class|fedex|dhl/.test(s)) return "other";
  if (/\bground\b/.test(s) || s === "standard") return "ground"; // before "next day": "(Next-Day Ship Out)"
  if (/next day|overnight/.test(s)) return "nextday";
  if (/2nd day|second day|2day|2 day/.test(s)) return "2day";
  return "other";
}

export const officeOfOrigin = (zip: string | null): Office | "OTHER" => {
  const z3 = (zip ?? "").slice(0, 3);
  if (z3 === OFFICE_ORIGIN.DETROIT.slice(0, 3)) return "DETROIT";
  if (z3 === OFFICE_ORIGIN.NASHVILLE.slice(0, 3)) return "NASHVILLE";
  return /^7[5-9]/.test(z3) ? "TEXAS" : "OTHER";
};
const otName = (n: string | null | undefined) => (n ? (n.startsWith("#") ? n : `#${n}`) : null);

// ── ShipStation (Shopify-orders account) ─────────────────────────────────────
const SS_TZ = "America/Los_Angeles";
export const ssShopifyConfigured = ssConfigured;
const ssGet = <T>(path: string) => ssCall<T>("GET", path);

interface SsShipment {
  shipmentId: number; orderNumber: string | null; createDate: string; shipmentCost: number | null;
  carrierCode: string | null; serviceCode: string | null; warehouseId: number | null; voided: boolean;
  weight: { value: number | null; units: string | null } | null;
  shipTo: { state: string | null; postalCode: string | null; country: string | null; company: string | null } | null;
  advancedOptions: { storeId: number | null } | null;
}
const toLb = (w: SsShipment["weight"]) => {
  if (!w || w.value == null) return null;
  const u = (w.units ?? "ounces").toLowerCase();
  return u.startsWith("ounce") ? w.value / 16 : u.startsWith("gram") ? w.value / 453.592 : w.value;
};

let warehouses = new Map<number, string | null>();
let ssStores = new Map<number, string>();
let ssMetaAt = 0;
async function ssMeta() {
  if (Date.now() - ssMetaAt < 6 * 3600_000 && warehouses.size) return;
  const wh = await ssGet<{ warehouseId: number; originAddress: { postalCode: string | null } | null }[]>("/warehouses");
  warehouses = new Map(wh.map((w) => [w.warehouseId, cleanZip(w.originAddress?.postalCode)]));
  const st = await ssGet<{ storeId: number; storeName: string }[]>("/stores?showInactive=true");
  ssStores = new Map(st.map((s) => [s.storeId, s.storeName.trim()]));
  ssMetaAt = Date.now();
}
// ShipStation store name → OT store code (names differ a little between the two systems).
const SS_STORE_CODE: [RegExp, string][] = [
  [/promo/i, "PROMO"], [/cheetah/i, "CHEETAH"], [/picasso/i, "PICASSO"], [/gang roll/i, "GANGROLL"],
  [/west coast/i, "WESTCOAST"], [/missouri/i, "MISSOURI"], [/lui?sville/i, "LUISVILLE"],
  [/music city/i, "MUSICCITY"], [/indiana/i, "INDIANA"], [/bostonian/i, "BOSTONIAN"],
];
/** OT store code of a ShipStation store name, or null ("Manual Orders"). */
export const ssStoreCodeOfName = (name: string) => SS_STORE_CODE.find(([re]) => re.test(name))?.[1] ?? null;
const ssStoreCode = (id: number | null | undefined) => {
  const name = id ? ssStores.get(id) : null;
  return name ? SS_STORE_CODE.find(([re]) => re.test(name))?.[1] ?? null : null;
};

/** Read every shipment created since `since` (inclusive day) and upsert it. Returns the count. */
export async function syncShipStationLabels(since: DateTime): Promise<number> {
  if (!ssShopifyConfigured()) return 0;
  await ssMeta();
  let n = 0;
  for (let page = 1; ; page++) {
    const d = await ssGet<{ shipments: SsShipment[]; pages: number }>(
      `/shipments?createDateStart=${since.setZone(SS_TZ).toFormat("yyyy-MM-dd")}&pageSize=500&page=${page}&sortBy=CreateDate&sortDir=ASC`
    );
    for (const s of d.shipments ?? []) {
      const at = DateTime.fromISO(s.createDate, { zone: SS_TZ });
      if (s.shipmentCost == null || !at.isValid) continue;
      const originZip = s.warehouseId ? warehouses.get(s.warehouseId) ?? null : null;
      const destZip = s.shipTo?.country && s.shipTo.country !== "US" ? null : cleanZip(s.shipTo?.postalCode);
      const data = {
        office: officeOfOrigin(originZip),
        storeCode: ssStoreCode(s.advancedOptions?.storeId),
        orderName: otName(s.orderNumber),
        carrier: s.carrierCode ?? "",
        rawService: s.serviceCode ?? "",
        service: normService(`${s.carrierCode ?? ""} ${s.serviceCode ?? ""}`),
        originZip, destZip,
        destState: s.shipTo?.state?.toUpperCase() ?? null,
        destBiz: s.shipTo ? !!(s.shipTo.company ?? "").trim() : null,
        zone: zoneOf(originZip, destZip),
        weightLb: toLb(s.weight),
        cost: s.shipmentCost,
        labelDate: at.toJSDate(),
        voided: !!s.voided,
      };
      await prisma.labelPrice.upsert({
        where: { source_sourceId: { source: "shipstation", sourceId: String(s.shipmentId) } },
        create: { source: "shipstation", sourceId: String(s.shipmentId), ...data },
        update: data,
      });
      n++;
    }
    if (page >= (d.pages || 1)) break;
  }
  return n;
}

// ── Shopify Shipping label costs (ShopifyQL, one Dev Dashboard app per store) ─
const QL_VERSION = "2026-10";
/** Stores whose app credentials are set: SHOPIFY_APP_<STORECODE>_CLIENT_ID / _CLIENT_SECRET. */
export function shopifyLabelStores(): string[] {
  return Object.keys(process.env)
    .map((k) => k.match(/^SHOPIFY_APP_([A-Z0-9]+)_CLIENT_ID$/)?.[1])
    .filter((c): c is string => !!c && !!process.env[`SHOPIFY_APP_${c}_CLIENT_SECRET`]);
}

const tokens = new Map<string, { token: string; until: number }>();
async function shopifyToken(storeCode: string, shop: string): Promise<string> {
  const hit = tokens.get(storeCode);
  if (hit && hit.until > Date.now() + 60_000) return hit.token;
  const res = await fetch(`https://${shop}.myshopify.com/admin/oauth/access_token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "client_credentials",
      client_id: process.env[`SHOPIFY_APP_${storeCode}_CLIENT_ID`] ?? "",
      client_secret: process.env[`SHOPIFY_APP_${storeCode}_CLIENT_SECRET`] ?? "",
    }),
  });
  if (!res.ok) throw new Error(`Shopify token ${storeCode} ${res.status}`);
  const j = (await res.json()) as { access_token: string; expires_in?: number };
  tokens.set(storeCode, { token: j.access_token, until: Date.now() + (j.expires_in ?? 3600) * 1000 });
  return j.access_token;
}

interface QlRow { day: string; order_name: string; shipping_carrier: string; shipping_service: string; package_weight: string | null; package_weight_units: string | null; shipping_label_costs: string; shipping_labels: string }
async function shopifyQl(storeCode: string, shop: string, query: string): Promise<QlRow[]> {
  const token = await shopifyToken(storeCode, shop);
  const res = await fetch(`https://${shop}.myshopify.com/admin/api/${QL_VERSION}/graphql.json`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Shopify-Access-Token": token },
    body: JSON.stringify({
      query: "query($q: String!){ shopifyqlQuery(query:$q){ tableData{ rows } parseErrors } }",
      variables: { q: query },
    }),
  });
  if (!res.ok) throw new Error(`ShopifyQL ${storeCode} ${res.status}`);
  const j = (await res.json()) as { errors?: unknown; data?: { shopifyqlQuery: { tableData: { rows: QlRow[] } | null; parseErrors: string[] } } };
  if (j.errors || !j.data) throw new Error(`ShopifyQL ${storeCode}: ${JSON.stringify(j.errors).slice(0, 200)}`);
  const q = j.data.shopifyqlQuery;
  if (q.parseErrors?.length || !q.tableData) throw new Error(`ShopifyQL ${storeCode}: ${q.parseErrors.join("; ")}`);
  return q.tableData.rows;
}
const QL_CHUNK_DAYS = 7;
const QL_LIMIT = 1000;

/**
 * Read one store's label costs for [since, today] and make LabelPrice match: new labels are
 * added, labels no longer reported (voided / refunded) are removed. Returns the label count.
 */
export async function syncShopifyLabels(storeCode: string, since: DateTime): Promise<number> {
  const store = await prisma.store.findUnique({ where: { code: storeCode } });
  if (!store) throw new Error(`Unknown store ${storeCode}`);
  const tz = store.timezone || "America/Chicago";
  const from = since.setZone(tz).startOf("day");
  const today = DateTime.now().setZone(tz).startOf("day");
  const originZip = storeOrigin(storeCode);
  const seen: string[] = [];
  for (let a = from; a <= today; a = a.plus({ days: QL_CHUNK_DAYS })) {
    const b = DateTime.min(a.plus({ days: QL_CHUNK_DAYS - 1 }), today);
    const rows = await shopifyQl(storeCode, store.shopifyIdentifier,
      "FROM shipping_labels SHOW shipping_label_costs, shipping_labels " +
      "GROUP BY day, order_name, shipping_carrier, shipping_service, package_weight, package_weight_units " +
      `SINCE ${a.toFormat("yyyy-MM-dd")} UNTIL ${b.toFormat("yyyy-MM-dd")} ORDER BY day ASC LIMIT ${QL_LIMIT}`);
    if (rows.length >= QL_LIMIT) throw new Error(`ShopifyQL ${storeCode}: ${a.toISODate()} window hit the row limit`);
    const names = [...new Set(rows.map((r) => otName(r.order_name)).filter((x): x is string => !!x))];
    const orders = await prisma.order.findMany({
      where: { storeCode, orderName: { in: names } },
      select: { orderName: true, shipZip: true, shipState: true, shipCountry: true, shipBiz: true },
    });
    const byName = new Map(orders.map((o) => [o.orderName, o]));
    for (const r of rows) {
      const count = Math.max(1, Number(r.shipping_labels) || 1);
      const total = Number(r.shipping_label_costs);
      if (!isFinite(total)) continue;
      const name = otName(r.order_name);
      const o = name ? byName.get(name) : undefined;
      const destZip = o && (o.shipCountry ?? "US") === "US" ? cleanZip(o.shipZip) : null;
      const w = r.package_weight == null || r.package_weight === "" ? null : Number(r.package_weight);
      const units = (r.package_weight_units ?? "lb").toLowerCase();
      const weightLb = w == null || !isFinite(w) ? null : units.startsWith("oz") ? w / 16 : units.startsWith("kg") ? w * 2.20462 : units === "g" ? w / 453.592 : w;
      const day = DateTime.fromISO(r.day.slice(0, 10), { zone: tz }).set({ hour: 12 });
      for (let i = 0; i < count; i++) {
        const sourceId = `${storeCode}|${r.order_name}|${r.day.slice(0, 10)}|${r.shipping_service}|${r.package_weight ?? ""}|${i}`;
        const data = {
          office: "TEXAS",
          storeCode, orderName: name,
          carrier: r.shipping_carrier ?? "",
          rawService: r.shipping_service ?? "",
          service: normService(`${r.shipping_carrier ?? ""} ${r.shipping_service ?? ""}`),
          originZip, destZip,
          destState: o?.shipState ?? null,
          destBiz: o?.shipBiz ?? null,
          zone: zoneOf(originZip, destZip),
          weightLb,
          cost: Math.round((total / count) * 100) / 100,
          labelDate: day.toJSDate(),
          voided: false,
        };
        await prisma.labelPrice.upsert({
          where: { source_sourceId: { source: "shopify", sourceId } },
          create: { source: "shopify", sourceId, ...data },
          update: data,
        });
        seen.push(sourceId);
      }
    }
  }
  // Labels Shopify no longer reports for this window were voided / refunded.
  await prisma.labelPrice.deleteMany({
    where: { source: "shopify", storeCode, labelDate: { gte: from.toJSDate() }, sourceId: { notIn: seen } },
  });
  return seen.length;
}
