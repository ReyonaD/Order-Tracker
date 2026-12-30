// Etsy orders from ShipStation (API v1). Every few minutes: fetch the orders modified since
// the last run and store each one tagged with its work types (EMBROIDERY, CUSTOM_DTF, LASER,
// APPAREL, DTF_TRANSFER, OTHER) from the EmbKindRule table. ShipStation dates have no
// offset and are Pacific time.
import { DateTime } from "luxon";
import { Prisma } from "@prisma/client";
import { prisma } from "../db";
import { Kind, isKind } from "../config/etsyKinds";

const SS_BASE = "https://ssapi.shipstation.com";
const SS_TZ = "America/Los_Angeles";
const CURSOR_KEY = "ss_modify_since";
const BACKFILL_DAYS = 30;
const OVERLAP_MIN = 10;

export const ssConfigured = () => !!(process.env.SS_API_KEY && process.env.SS_API_SECRET);

async function ssGet<T>(path: string): Promise<T> {
  const auth = Buffer.from(`${process.env.SS_API_KEY}:${process.env.SS_API_SECRET}`).toString("base64");
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(`${SS_BASE}${path}`, { headers: { Authorization: `Basic ${auth}` } });
    if (res.status === 429 && attempt < 3) {
      const wait = Number(res.headers.get("x-rate-limit-reset") || 30);
      await new Promise((r) => setTimeout(r, (wait + 1) * 1000));
      continue;
    }
    if (!res.ok) throw new Error(`ShipStation ${res.status}: ${(await res.text()).slice(0, 200)}`);
    return (await res.json()) as T;
  }
}

interface SsItem { name: string | null; sku: string | null; quantity: number; unitPrice: number | null; imageUrl: string | null; options: { name: string; value: string }[] | null }
interface SsOrder {
  orderId: number; orderNumber: string; orderDate: string; paymentDate: string | null; shipByDate: string | null;
  modifyDate: string; orderStatus: string; shipDate: string | null; shipTo: { name: string | null } | null;
  items: SsItem[]; advancedOptions: { storeId: number | null } | null;
}

const ssDate = (s: string | null | undefined) => {
  if (!s) return null;
  const d = DateTime.fromISO(s, { zone: SS_TZ });
  return d.isValid ? d.toJSDate() : null;
};

/** The sheet's product names, from an item's title. */
export function productType(name: string): string {
  const n = name.toLowerCase();
  if (/\bpolo\b/.test(n)) return "SHIRT-POLO";
  if (/hoodie/.test(n)) return "HOODIE";
  if (/sweatshirt|crewneck|sweater/.test(n)) return "SWEATSHIRT";
  if (/towel/.test(n)) return "Towel";
  if (/\bbag\b|pouch|tote/.test(n)) return "BAG";
  if (/napkin/.test(n)) return "NAPKIN";
  if (/\bhat\b|\bcap\b|beanie/.test(n)) return "HAT";
  if (/blanket/.test(n)) return "BLANKET";
  if (/wall art|hoop/.test(n)) return "WALL ART";
  if (/patch/.test(n)) return "PATCH";
  if (/clipboard/.test(n)) return "CLIPBOARD";
  if (/wallet/.test(n)) return "WALLET";
  if (/ornament/.test(n)) return "ORNAMENT";
  if (/mirror/.test(n)) return "MIRROR";
  if (/jewelry/.test(n)) return "JEWELRY CASE";
  if (/shirt|\btee\b/.test(n)) return "Shirt";
  return "OTHER";
}

// ── Work-type rules ──────────────────────────────────────────────────────────
interface Rule { kind: Kind; field: "sku" | "name"; re: RegExp }
let rules: Rule[] = [];
let rulesAt = 0;
export async function loadRules(force = false): Promise<Rule[]> {
  if (!force && rules.length && Date.now() - rulesAt < 60_000) return rules;
  const rows = await prisma.embKindRule.findMany({ orderBy: [{ position: "asc" }, { createdAt: "asc" }] });
  const next: Rule[] = [];
  for (const r of rows) {
    if (!isKind(r.kind) || (r.field !== "sku" && r.field !== "name")) continue;
    try { next.push({ kind: r.kind, field: r.field, re: new RegExp(r.pattern, "i") }); } catch { /* a bad pattern is skipped */ }
  }
  rules = next; rulesAt = Date.now();
  return rules;
}
/** First matching rule wins; nothing matches → OTHER. */
export function classifyItem(name: string | null | undefined, sku: string | null | undefined, rs: Rule[] = rules): Kind {
  for (const r of rs) if (r.re.test((r.field === "sku" ? sku : name) ?? "")) return r.kind;
  return "OTHER";
}
/** The order's kinds = its items' kinds; OTHER only when nothing else matched. */
export function orderKinds(itemKinds: Kind[]): Kind[] {
  const set = new Set(itemKinds);
  if (set.size > 1) set.delete("OTHER");
  return set.size ? [...set] : ["OTHER"];
}
// Discounts and other negative lines are not products
const isProductLine = (i: { name: string | null; unitPrice?: number | null }) => (i.name ?? "") !== "Discount" && (i.unitPrice ?? 0) >= 0;

let storeNames = new Map<number, string>();
let storesAt = 0;
async function shopName(storeId: number | null | undefined) {
  if (!storeId) return null;
  if (Date.now() - storesAt > 6 * 3600_000 || !storeNames.has(storeId)) {
    const stores = await ssGet<{ storeId: number; storeName: string }[]>("/stores?showInactive=true");
    storeNames = new Map(stores.map((s) => [s.storeId, s.storeName.trim()]));
    storesAt = Date.now();
  }
  return storeNames.get(storeId) ?? null;
}

/** Insert/update one ShipStation order. Returns its kinds. */
export async function upsertSsOrder(o: SsOrder): Promise<Kind[]> {
  const rs = await loadRules();
  const lines = o.items.filter(isProductLine);
  const items = lines.map((i) => ({
    name: i.name, sku: i.sku, quantity: i.quantity, imageUrl: i.imageUrl,
    options: (i.options ?? []).map((p) => ({ name: p.name, value: p.value })),
    kind: classifyItem(i.name, i.sku, rs),
  }));
  let kinds = orderKinds(items.map((i) => i.kind));
  let products = [...new Set(lines.map((i) => productType(i.name ?? "")))].join(", ");
  let stored: Prisma.InputJsonValue = items as Prisma.InputJsonValue;
  // A re-send made by hand in ShipStation (same order number, a new label) has no item lines:
  // it is the same product again, so it takes the items and work type of the order it repeats.
  // Without this it matched no rule and was on no page.
  const twins = await prisma.embOrder.findMany({
    where: { orderNumber: o.orderNumber, ssOrderId: { not: o.orderId } },
    select: { id: true, items: true, kinds: true, products: true }, orderBy: { orderDate: "asc" },
  });
  const itemsOf = (t: { items: Prisma.JsonValue }) => (Array.isArray(t.items) ? t.items : []);
  if (!items.length) {
    const src = twins.find((t) => itemsOf(t).length > 0);
    if (src) { kinds = src.kinds.filter(isKind); products = src.products; stored = src.items as Prisma.InputJsonValue; }
  }
  const data = {
    orderNumber: o.orderNumber,
    storeId: o.advancedOptions?.storeId ?? null,
    shopName: await shopName(o.advancedOptions?.storeId),
    // the Etsy purchase date; ShipStation's orderDate can be a later re-import
    orderDate: ssDate(o.paymentDate) ?? ssDate(o.orderDate) ?? new Date(),
    shipByDate: ssDate(o.shipByDate),
    ssStatus: o.orderStatus,
    shippedAt: o.orderStatus === "shipped" ? ssDate(o.shipDate) : null,
    customerName: o.shipTo?.name ?? null,
    products,
    items: stored,
    kinds,
    ssModifiedAt: ssDate(o.modifyDate),
  };
  const prev = await prisma.embOrder.findUnique({ where: { ssOrderId: o.orderId }, select: { printStatus: true, orderStatus: true } });
  // a cancelled order shows CANCELED in order status, and in print status unless it was already printed;
  // a value someone picked by hand is kept
  const cancel = o.orderStatus === "cancelled" ? {
    ...(!prev?.orderStatus ? { orderStatus: "CANCELED" } : {}),
    ...(!prev?.printStatus ? { printStatus: "CANCELED" } : {}),
  } : {};
  await prisma.embOrder.upsert({
    where: { ssOrderId: o.orderId },
    create: { ssOrderId: o.orderId, ...data, ...cancel },
    update: { ...data, ...cancel },
  });
  // the other way round: this order has items and a re-send of it arrived first
  if (items.length) {
    const empty = twins.filter((t) => itemsOf(t).length === 0).map((t) => t.id);
    if (empty.length) await prisma.embOrder.updateMany({ where: { id: { in: empty } }, data: { kinds, products, items: stored } });
  }
  return kinds;
}

/** Re-run the rules over the stored items (after a rule change); returns how many orders changed. */
export async function reclassifyAll(): Promise<number> {
  const rs = await loadRules(true);
  let changed = 0;
  const orders = await prisma.embOrder.findMany({ select: { id: true, items: true, kinds: true } });
  for (const o of orders) {
    const items = (Array.isArray(o.items) ? o.items : []) as { name: string | null; sku: string | null; kind?: string }[];
    const next = items.map((i) => ({ ...i, kind: classifyItem(i.name, i.sku, rs) }));
    const kinds = orderKinds(next.map((i) => i.kind));
    const same = kinds.length === o.kinds.length && kinds.every((k) => o.kinds.includes(k)) && next.every((i, n) => i.kind === items[n]?.kind);
    if (same) continue;
    await prisma.embOrder.update({ where: { id: o.id }, data: { kinds, items: next as Prisma.InputJsonValue } });
    changed++;
  }
  return changed;
}

let running = false;
let lastRun: { at: Date; fetched: number; embroidery: number; error: string | null } | null = null;
export const syncStatus = () => lastRun;

/** Pull every order modified since the cursor (first run: the last 30 days). */
export async function syncShipStation(): Promise<void> {
  if (!ssConfigured() || running) return;
  running = true;
  let fetched = 0, embroidery = 0;
  try {
    const cur = await prisma.embSyncState.findUnique({ where: { key: CURSOR_KEY } });
    const since = cur ? DateTime.fromISO(cur.value, { zone: SS_TZ }).minus({ minutes: OVERLAP_MIN })
      : DateTime.now().setZone(SS_TZ).minus({ days: BACKFILL_DAYS });
    const sinceStr = since.toFormat("yyyy-MM-dd HH:mm:ss");
    let maxModify = cur?.value ?? since.toISO({ includeOffset: false })!;
    for (let page = 1; ; page++) {
      const r = await ssGet<{ orders: SsOrder[]; pages: number }>(
        `/orders?modifyDateStart=${encodeURIComponent(sinceStr)}&sortBy=ModifyDate&sortDir=ASC&pageSize=500&page=${page}`);
      for (const o of r.orders) {
        fetched++;
        if ((await upsertSsOrder(o)).includes("EMBROIDERY")) embroidery++;
        if (o.modifyDate > maxModify) maxModify = o.modifyDate;
      }
      if (page >= r.pages) break;
    }
    await prisma.embSyncState.upsert({ where: { key: CURSOR_KEY }, create: { key: CURSOR_KEY, value: maxModify }, update: { value: maxModify } });
    lastRun = { at: new Date(), fetched, embroidery, error: null };
  } catch (e) {
    lastRun = { at: new Date(), fetched, embroidery, error: (e as Error).message };
    console.warn("Etsy ShipStation sync:", (e as Error).message);
  } finally {
    running = false;
  }
}

/** A scanned/searched order number that isn't here yet: ask ShipStation directly. */
export async function fetchByOrderNumber(orderNumber: string): Promise<boolean> {
  if (!ssConfigured()) return false;
  const r = await ssGet<{ orders: SsOrder[] }>(`/orders?orderNumber=${encodeURIComponent(orderNumber)}`);
  let found = false;
  for (const o of r.orders) if (o.orderNumber === orderNumber) { await upsertSsOrder(o); found = true; }
  return found;
}
