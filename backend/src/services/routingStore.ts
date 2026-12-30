// The database side of the routing engine: settings, quota usage, the decision log and the
// live assignment. In SHADOW mode the decision is written down and nothing else happens — no
// screen, folder or agent reads it (docs/routing-plan.md, stage A1). In LIVE mode the order's
// route columns are what the file distributor follows (stage A2 and later).
import { Prisma } from "@prisma/client";
import { DateTime } from "luxon";
import { prisma } from "../db";
import type { Office } from "./labelPrices";
import { priceTable } from "./priceTable";
import { Decision, OFFICE_TZ, OrderFacts, RoutingConfig, RoutingContext, decide, defaultOffice, normalizeRouting, orderContents, productionDay } from "./routing";
import { OFFICE_FOLDERS, OfficeFolder, centerGroup, orderPlacement } from "./routeFolder";

const CONFIG_KEY = "routing";
let cfgCache: { cfg: RoutingConfig; at: number } | null = null;

/** Routing settings (AppConfig "routing"); OFF until someone turns it on. */
export async function getRoutingConfig(maxAgeMs = 30_000): Promise<RoutingConfig> {
  if (!cfgCache || Date.now() - cfgCache.at > maxAgeMs) {
    const row = await prisma.appConfig.findUnique({ where: { key: CONFIG_KEY } });
    cfgCache = { cfg: normalizeRouting(row?.value), at: Date.now() };
  }
  return cfgCache.cfg;
}
// Settings are written one at a time (advisory lock) from what is stored at that moment, and
// in two separate halves: the ship-from writer's settings can only be changed through
// saveShipFromSettings. So saving the routing settings from a page that was opened a while
// ago can never switch the ship-from writer back on after it stopped itself.
async function writeConfig(build: (stored: RoutingConfig) => RoutingConfig): Promise<RoutingConfig> {
  const cfg = await prisma.$transaction(async (tx) => {
    await tx.$executeRawUnsafe("SELECT pg_advisory_xact_lock(772002)");
    const row = await tx.appConfig.findUnique({ where: { key: CONFIG_KEY } });
    const next = normalizeRouting(build(normalizeRouting(row?.value)));
    const value = next as unknown as Prisma.InputJsonValue;
    await tx.appConfig.upsert({ where: { key: CONFIG_KEY }, create: { key: CONFIG_KEY, value }, update: { value } });
    return next;
  }, { timeout: 20_000, maxWait: 20_000 });
  cfgCache = { cfg, at: Date.now() };
  return cfg;
}
/** Routing settings — everything except `shipFrom`, which keeps its stored value. */
export const saveRoutingConfig = (raw: unknown): Promise<RoutingConfig> =>
  writeConfig((stored) => ({ ...normalizeRouting(raw), shipFrom: stored.shipFrom }));
/** The ship-from writer's settings only (services/shipFrom.ts). */
export const saveShipFromSettings = (change: (cur: RoutingConfig["shipFrom"]) => RoutingConfig["shipFrom"]): Promise<RoutingConfig> =>
  writeConfig((stored) => ({ ...stored, shipFrom: change(stored.shipFrom) }));

// ── The decision for one order ───────────────────────────────────────────────
type OrderRow = OrderFacts & { id: string; orderName: string; status: string; shadowAt: Date | null; routeAt: Date | null };
const FACTS = {
  id: true, orderName: true, storeCode: true, isPickup: true, orderDate: true, shippingMethod: true, status: true,
  shipState: true, shipZip: true, shipCountry: true, shipBiz: true, lineItems: true, shadowAt: true, routeAt: true,
} as const;
type Db = Prisma.TransactionClient | typeof prisma;
type Usage = Map<string, { dtf: number; uv: number }>;

/** Inches already assigned per "OFFICE|day", for the production days around `at`. */
async function usageAround(db: Db, mode: string, at: Date): Promise<Usage> {
  const rows = await db.routeEvent.groupBy({
    by: ["office", "prodDay"],
    where: { mode, superseded: false, office: { in: ["DETROIT", "NASHVILLE"] }, prodDay: { in: candidateDays(at) } },
    _sum: { dtfInches: true, uvInches: true },
  });
  return new Map(rows.map((r) => [`${r.office}|${r.prodDay}`, { dtf: r._sum.dtfInches ?? 0, uv: r._sum.uvInches ?? 0 }]));
}

export const eventData = (o: { id: string; orderName: string; storeCode: string; orderDate: Date }, d: Decision, mode: string, runId: string | null = null) => ({
  mode, runId, orderId: o.id, orderName: o.orderName, storeCode: o.storeCode, orderDate: o.orderDate,
  office: d.office, defaultOffice: d.defaultOffice, rule: d.rule, saving: d.saving, prodDay: d.prodDay,
  dtfInches: d.dtfInches, uvInches: d.uvInches,
  detail: { reason: d.reason, ...d.detail } as unknown as Prisma.InputJsonValue,
});

// Live decisions are made one at a time (Postgres advisory lock, held to the end of the
// transaction): the quota is read and written under it, so fifty orders in the same second
// cannot squeeze past a day's ceiling together.
const liveLock = (tx: Prisma.TransactionClient) => tx.$executeRawUnsafe("SELECT pg_advisory_xact_lock(772001)");
const TX = { timeout: 20_000, maxWait: 20_000 };

/**
 * Decide once for a new shipping order and write it down. Does nothing when routing is
 * OFF, for pickups, or when the order already has a decision — a re-delivered webhook never
 * changes it. Returns the decision, or null.
 *   SHADOW: RouteEvent + the order's shadow columns; nothing reads them.
 *   LIVE:   RouteEvent + the order's route columns; the file distributor follows them.
 */
export async function recordDecision(orderId: string): Promise<Decision | null> {
  const cfg = await getRoutingConfig();
  if (cfg.mode === "OFF") return null;
  const o = (await prisma.order.findUnique({ where: { id: orderId }, select: FACTS })) as OrderRow | null;
  if (!o || o.isPickup) return null;
  if (cfg.mode === "SHADOW" ? o.shadowAt : o.routeAt || o.status === "CANCELLED") return null;

  const table = await priceTable();
  const ctxOf = (used: Usage): RoutingContext => ({
    price: (q) => table.estimate(q, o.orderDate.getTime()),
    usage: (office, day) => used.get(`${office}|${day}`) ?? { dtf: 0, uv: 0 },
  });

  if (cfg.mode === "SHADOW") {
    // Quota usage is read before deciding; two orders in the same second could both squeeze
    // into the last inches of a day, which does not matter for a log nobody acts on.
    const d = decide(o, cfg, ctxOf(await usageAround(prisma, "SHADOW", o.orderDate)));
    // Two deliveries of the same order can arrive together (orders/create + orders/updated):
    // whoever stamps the order first writes the log line, the other one steps back.
    const wrote = await prisma.$transaction(async (tx) => {
      const claimed = await tx.order.updateMany({
        where: { id: o.id, shadowAt: null },
        data: { shadowOffice: d.office, shadowRule: d.rule, shadowSaving: d.saving, shadowAt: new Date() },
      });
      if (claimed.count === 0) return false;
      await tx.routeEvent.create({ data: eventData(o, d, "SHADOW") });
      return true;
    });
    return wrote ? d : null;
  }

  return prisma.$transaction(async (tx) => {
    await liveLock(tx);
    const cur = await tx.order.findUnique({ where: { id: o.id }, select: { routeAt: true, status: true } });
    if (!cur || cur.routeAt || cur.status === "CANCELLED") return null;
    const d = decide(o, cfg, ctxOf(await usageAround(tx, "LIVE", o.orderDate)));
    await tx.order.update({ where: { id: o.id }, data: { routeOffice: d.office, routeRule: d.rule, routeAt: new Date(), routeBy: null } });
    await tx.routeEvent.create({ data: eventData(o, d, "LIVE") });
    return d;
  }, TX);
}
/** The name this had while only shadow mode existed. */
export const recordShadowDecision = recordDecision;

/**
 * The order was cancelled: its live assignment stops counting for the office's quota.
 * The order keeps its office (files already there are only marked, not moved back).
 */
export async function voidDecision(orderId: string, why = "order cancelled"): Promise<boolean> {
  return prisma.$transaction(async (tx) => {
    await liveLock(tx);
    const live = await tx.routeEvent.findFirst({ where: { orderId, mode: "LIVE", superseded: false }, orderBy: { at: "desc" } });
    if (!live || live.rule === "CANCEL") return false;
    await tx.routeEvent.updateMany({ where: { orderId, mode: "LIVE", superseded: false }, data: { superseded: true } });
    await tx.routeEvent.create({
      data: {
        mode: "LIVE", orderId, orderName: live.orderName, storeCode: live.storeCode, orderDate: live.orderDate,
        office: live.office, defaultOffice: live.defaultOffice, rule: "CANCEL", saving: null, prodDay: null,
        dtfInches: 0, uvInches: 0, detail: { reason: why },
      },
    });
    return true;
  }, TX);
}

/**
 * Admin moves a shipping order to another office, with a reason. Works in every mode (it is
 * also the exception path while the engine is off). The inches leave the old office's quota
 * and count at the new office for the production day of the change; ceilings are not
 * checked — a person decided.
 */
export async function setOfficeManually(orderId: string, office: Office, by: string, reason: string): Promise<{ orderName: string; from: Office; office: Office }> {
  const cfg = await getRoutingConfig(0);
  const o = await prisma.order.findUnique({ where: { id: orderId }, select: { ...FACTS, routeOffice: true } });
  if (!o) throw new Error("order not found");
  if (o.isPickup) throw new Error("a pickup order is printed at its pickup point's office; only shipping orders can be moved");
  if (o.status === "CANCELLED") throw new Error("the order is cancelled");
  const c = orderContents(o.lineItems);
  if (c.tshirt && office !== "TEXAS") throw new Error("orders with a garment are printed in Texas");
  const home = defaultOffice(o.storeCode, o.shipState, cfg);
  const from = (o.routeOffice as Office | null) ?? home;
  const prodDay = office === "TEXAS" ? null : productionDay(DateTime.now().setZone(OFFICE_TZ[office]), cfg.offices[office]);
  await prisma.$transaction(async (tx) => {
    await liveLock(tx);
    await tx.routeEvent.updateMany({ where: { orderId, mode: "LIVE", superseded: false }, data: { superseded: true } });
    // an admin's office change replaces an earlier dispatcher move: the office rules place the files again
    await tx.order.update({ where: { id: orderId }, data: { routeOffice: office, routeRule: "MANUAL", routeAt: new Date(), routeBy: by, printCenter: null, printCenterAt: null, printCenterBy: null } });
    await tx.routeEvent.create({
      data: {
        mode: "LIVE", orderId, orderName: o.orderName, storeCode: o.storeCode, orderDate: o.orderDate,
        office, defaultOffice: home, rule: "MANUAL", saving: null, prodDay, dtfInches: c.dtfInches, uvInches: c.uvInches,
        detail: { reason: reason.slice(0, 300), by, from },
      },
    });
  }, TX);
  return { orderName: o.orderName, from, office };
}

/** The print center an order's files go to right now, and the one the rules alone would pick. */
export function centersOf(
  o: { storeCode: string; isPickup: boolean; displayShippingMethod: string | null; shipState: string | null; lineItems: unknown; routeOffice: string | null; printCenter: string | null },
  cfg: RoutingConfig,
): { now: OfficeFolder | null; byRules: OfficeFolder | null; why: string } {
  const office = o.isPickup ? null : ((o.routeOffice as Office | null) ?? defaultOffice(o.storeCode, o.shipState, cfg));
  const base = { storeCode: o.storeCode, isPickup: o.isPickup, displayShippingMethod: o.displayShippingMethod, tshirt: orderContents(o.lineItems).tshirt, office };
  const rules = orderPlacement(base);
  const center = OFFICE_FOLDERS.includes(o.printCenter as OfficeFolder) ? (o.printCenter as OfficeFolder) : null;
  return { now: center ?? rules.office, byRules: rules.office, why: center ? "moved by the dispatcher" : rules.why };
}

/**
 * Stage S: a dispatcher sends one order to another print center (any of the six, pickups
 * too). The order keeps its pickup point; only where it is printed changes. For a shipping
 * order the label origin follows the center's group (Texas / Detroit / Nashville) and the
 * engine never touches the order again. DTF Monitor reads the change (rule DISPATCH) and
 * moves the order's waiting files. The caller has checked that no sheet is on a machine.
 */
export async function moveToCenter(orderId: string, center: OfficeFolder, by: string, note: string): Promise<{ orderName: string; from: OfficeFolder | null; to: OfficeFolder; pickup: boolean }> {
  const cfg = await getRoutingConfig(0);
  const o = await prisma.order.findUnique({ where: { id: orderId }, select: { ...FACTS, displayShippingMethod: true, routeOffice: true, printCenter: true } });
  if (!o) throw new Error("order not found");
  if (o.status === "CANCELLED") throw new Error("the order is cancelled");
  const from = centersOf(o, cfg).now;
  if (from === center) throw new Error(`the order is already with ${center}`);
  const group = centerGroup(center);
  const c = orderContents(o.lineItems);
  const home = from ? centerGroup(from) : defaultOffice(o.storeCode, o.shipState, cfg);
  const prodDay = group === "TEXAS" ? null : productionDay(DateTime.now().setZone(OFFICE_TZ[group]), cfg.offices[group]);
  const now = new Date();
  await prisma.$transaction(async (tx) => {
    await liveLock(tx);
    await tx.routeEvent.updateMany({ where: { orderId, mode: "LIVE", superseded: false }, data: { superseded: true } });
    await tx.order.update({
      where: { id: orderId },
      data: {
        printCenter: center, printCenterAt: now, printCenterBy: by,
        // shipping: the label is bought from the center's group, and the order is no longer the engine's
        ...(o.isPickup ? {} : { routeOffice: group, routeRule: "MANUAL", routeAt: now, routeBy: by }),
      },
    });
    await tx.routeEvent.create({
      data: {
        mode: "LIVE", orderId, orderName: o.orderName, storeCode: o.storeCode, orderDate: o.orderDate,
        office: group, defaultOffice: home, rule: "DISPATCH", saving: null, prodDay, dtfInches: c.dtfInches, uvInches: c.uvInches,
        detail: { reason: note.slice(0, 300), by, from, to: center, pickup: o.isPickup },
      },
    });
  }, TX);
  return { orderName: o.orderName, from, to: center, pickup: o.isPickup };
}

/** Production days an order placed at `at` can fall on: that day and the next few. */
function candidateDays(at: Date): string[] {
  const out: string[] = [];
  for (let i = -1; i <= 4; i++) out.push(new Date(at.getTime() + i * 86_400_000).toISOString().slice(0, 10));
  return out;
}
