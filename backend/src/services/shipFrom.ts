// Ship-from writer (docs/routing-plan.md §3.3, stage E1).
//
// When a shipping order is assigned to Detroit or Nashville — by the engine, an admin or
// the dispatcher — the label has to be bought from that office's address. This sets the
// order's ship-from location in the Shopify-orders ShipStation account, so nobody picks an
// address by hand. It changes ONE field of one order (advancedOptions.warehouseId) and
// nothing else, and it checks that after every write:
//   - ShipStation v1 has no partial update: the order is read, that one field is changed and
//     the whole record is sent back (POST /orders/createorder with the same orderKey).
//   - Right after the write the order is read again and compared with what was read before.
//     Any other difference stops the writer (mode → OFF) and says so in Admin › Routing.
//   - An order whose label is already bought, or that is cancelled / split / fulfilled
//     elsewhere, is never written; it is listed instead.
// The address follows where the order is really printed: the first printed sheet's office
// wins over the assignment (unless the dispatcher moved the order after that print).
//
// Modes (Admin › Routing): OFF, DRY (everything except the write; says what it would do) and
// ON. ON writes only on a server started with ROUTING_ALLOW_SHIPFROM=1 — without it ON
// behaves like DRY, so a click in Admin cannot start writing before the stage is approved.
import { Prisma, ShipFromSync } from "@prisma/client";
import { DateTime } from "luxon";
import { prisma } from "../db";
import { Office, officeOfOrigin, ssStoreCodeOfName } from "./labelPrices";
import { centerGroup } from "./routeFolder";
import { ROUTED_OFFICES, RoutedOffice, RoutingConfig } from "./routing";
import { centersOf, getRoutingConfig, saveShipFromSettings } from "./routingStore";
import { SsError, ssCall, ssConfigured } from "./ssClient";

export const shipFromWriteAllowed = () => process.env.ROUTING_ALLOW_SHIPFROM === "1";
export type ShipFromMode = "OFF" | "DRY" | "ON";
/** What really happens: ON without the server switch is a dry run. */
export const effectiveMode = (cfg: RoutingConfig): ShipFromMode =>
  cfg.shipFrom.mode === "ON" && !shipFromWriteAllowed() ? "DRY" : cfg.shipFrom.mode;

// ── ShipStation shapes (only what is read here; the rest of the order is passed through) ──
export interface SsOrder {
  orderId: number;
  orderNumber: string;
  orderKey: string | null;
  orderStatus: string;
  externallyFulfilled?: boolean;
  advancedOptions: { warehouseId: number | null; storeId: number | null; mergedOrSplit?: boolean; [k: string]: unknown } | null;
  [k: string]: unknown;
}
export interface SsWarehouse { warehouseId: number; warehouseName: string; originAddress: { city?: string | null; state?: string | null; postalCode?: string | null } | null }
interface SsStore { storeId: number; storeName: string }

const OPEN = new Set(["awaiting_payment", "awaiting_shipment", "on_hold"]);
const bare = (n: string | null | undefined) => String(n ?? "").trim().replace(/^#/, "").toUpperCase();

// ── Pure rules ───────────────────────────────────────────────────────────────
export type Picked = { kind: "one"; order: SsOrder } | { kind: "none" } | { kind: "many"; n: number };
/**
 * The ShipStation order of an OT order. ShipStation's search is "starts with", so PRO240
 * also returns PRO2401…: only the exact number counts, and only in the order's own store.
 * A cancelled copy next to one open order is ignored.
 */
export function pickOrder(found: SsOrder[], orderName: string, storeIds: number[]): Picked {
  let hits = found.filter((o) => bare(o.orderNumber) === bare(orderName));
  if (storeIds.length) hits = hits.filter((o) => o.advancedOptions?.storeId != null && storeIds.includes(o.advancedOptions.storeId));
  if (hits.length > 1) {
    const open = hits.filter((o) => OPEN.has(o.orderStatus));
    if (open.length === 1) hits = open;
  }
  return hits.length === 1 ? { kind: "one", order: hits[0] } : hits.length === 0 ? { kind: "none" } : { kind: "many", n: hits.length };
}

export type Plan =
  | { action: "write"; body: SsOrder; from: number | null }
  | { action: "none"; state: "OK" | "LOCKED" | "SKIPPED" | "AMBIGUOUS"; note: string };
/** What to do with this ShipStation order so that it ships from `want`. Never changes its argument. */
export function planWrite(o: SsOrder, want: number, name: (id: number | null) => string): Plan {
  const cur = o.advancedOptions?.warehouseId ?? null;
  if (o.orderStatus === "shipped") {
    return cur === want ? { action: "none", state: "OK", note: `label bought from ${name(cur)}` }
      : { action: "none", state: "LOCKED", note: `label already bought from ${name(cur)}, not ${name(want)}` };
  }
  if (o.orderStatus === "cancelled") return { action: "none", state: "SKIPPED", note: "cancelled in ShipStation" };
  if (!OPEN.has(o.orderStatus)) return { action: "none", state: "LOCKED", note: `ShipStation status "${o.orderStatus}" cannot be changed` };
  if (cur === want) return { action: "none", state: "OK", note: `already ${name(want)}` };
  if (!o.advancedOptions) return { action: "none", state: "AMBIGUOUS", note: "the ShipStation order has no ship-from field" };
  if (o.advancedOptions.mergedOrSplit) return { action: "none", state: "AMBIGUOUS", note: "split or merged in ShipStation: choose the ship-from by hand" };
  if (o.externallyFulfilled) return { action: "none", state: "LOCKED", note: "fulfilled outside ShipStation" };
  if (!o.orderKey || !o.orderId) return { action: "none", state: "AMBIGUOUS", note: "the ShipStation order has no key to update it by" };
  const body = JSON.parse(JSON.stringify(o)) as SsOrder;
  (body.advancedOptions as NonNullable<SsOrder["advancedOptions"]>).warehouseId = want;
  return { action: "write", body, from: cur };
}

/** Paths at which two JSON values differ ("shipTo.street1", "items[0].quantity"). */
export function diffPaths(a: unknown, b: unknown, path = "", out: string[] = []): string[] {
  if (out.length >= 25) return out;
  if (a === b) return out;
  const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;
  if (Array.isArray(a) && Array.isArray(b)) {
    for (let i = 0; i < Math.max(a.length, b.length); i++) diffPaths(a[i], b[i], `${path}[${i}]`, out);
    return out;
  }
  if (isObj(a) && isObj(b) && !Array.isArray(a) && !Array.isArray(b)) {
    for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) diffPaths(a[k], b[k], path ? `${path}.${k}` : k, out);
    return out;
  }
  out.push(path || "(whole order)");
  return out;
}
// The write itself, and the timestamps ShipStation stamps on every update.
const EXPECTED = [/^advancedOptions\.warehouseId$/, /^modifyDate$/, /^items\[\d+\]\.modifyDate$/];
/** Everything that changed between the order before and after the write, other than the ship-from. */
export const unexpectedChanges = (before: SsOrder, after: SsOrder) => diffPaths(before, after).filter((p) => !EXPECTED.some((re) => re.test(p)));

/** Office of a machine: its DTF Monitor warehouse decides; the name is the fallback. Null = unknown. */
export function machineOffice(machine: string, warehouseOf: Map<string, string>): Office | null {
  const wh = warehouseOf.get(machine);
  if (wh !== undefined) return /detroit/i.test(wh) ? "DETROIT" : /nashville/i.test(wh) ? "NASHVILLE" : "TEXAS";
  return /^detroit/i.test(machine) ? "DETROIT" : /^nashville/i.test(machine) ? "NASHVILLE" : null;
}

export interface ShipOrder {
  storeCode: string; isPickup: boolean; status: string; displayShippingMethod: string | null; shipState: string | null; lineItems: unknown;
  routeOffice: string | null; printCenter: string | null; printCenterAt: Date | null;
  sheets: { machine: string | null; printedAt: Date | null }[];
}
/**
 * The office the label has to come from, or null (pickup, cancelled, cannot be placed).
 * Where the first sheet was really printed wins over the assignment — unless the dispatcher
 * sent the order somewhere else after that print (then the rest is finished there).
 */
export function wantedOffice(o: ShipOrder, cfg: RoutingConfig, officeOf: (machine: string) => Office | null): Office | null {
  if (o.isPickup || o.status === "CANCELLED") return null;
  const center = centersOf(o, cfg).now;
  const assigned = center ? centerGroup(center) : null;
  const first = o.sheets.filter((s) => s.printedAt && s.machine).sort((a, b) => (a.printedAt as Date).getTime() - (b.printedAt as Date).getTime())[0];
  if (!first) return assigned;
  const movedAfter = !!o.printCenter && !!o.printCenterAt && o.printCenterAt.getTime() > (first.printedAt as Date).getTime();
  return movedAfter ? assigned : officeOf(first.machine as string) ?? assigned;
}

// ── ShipStation account facts (ship-from locations, stores), cached ──────────
interface Account { warehouses: SsWarehouse[]; stores: SsStore[]; at: number }
let account: Account | null = null;
export async function ssAccount(maxAgeMs = 10 * 60_000): Promise<Account> {
  if (!account || Date.now() - account.at > maxAgeMs) {
    const warehouses = await ssCall<SsWarehouse[]>("GET", "/warehouses");
    const stores = await ssCall<SsStore[]>("GET", "/stores?showInactive=true");
    account = { warehouses, stores, at: Date.now() };
  }
  return account;
}
export const resetShipFromCache = () => { account = null; };
/** The one ship-from location in each routed office's ZIP area, when there is exactly one. */
export function detectWarehouses(list: SsWarehouse[]): Record<RoutedOffice, number | null> {
  const out = {} as Record<RoutedOffice, number | null>;
  for (const office of ROUTED_OFFICES) {
    const hits = list.filter((w) => officeOfOrigin((w.originAddress?.postalCode ?? "").trim().slice(0, 5)) === office);
    out[office] = hits.length === 1 ? hits[0].warehouseId : null;
  }
  return out;
}

// ── The job ──────────────────────────────────────────────────────────────────
const STATE_KEY = "routingShipFrom";
const LOOK_BACK_DAYS = 21;
// ShipStation fetches the stores' orders in batches, about every 2 h 40 min (measured
// 2026-12-30 on 963 orders: median 95 min after the Shopify order, 90% within 3.2 h, a few
// only the next morning). So an order is normally NOT there when it is assigned:
//   - every pass asks once for the orders ShipStation imported in the last minutes and
//     handles the waiting ones among them at once (one call, whatever the number waiting);
//   - each waiting order is also looked up by its number every 15 minutes;
//   - after 8 hours without it the order is reported (MISSING) and looked up hourly.
const FIND_FOR_MS = 8 * 3600_000;
const MIN = 60_000;
const SS_TZ = "America/Los_Angeles"; // the account's clock: every date ShipStation takes or returns
const FULL_EVERY_MS = 5 * MIN; // every open routed order is compared with its row this often; in between only changed ones
export interface ShipFromState {
  at?: string; mode?: ShipFromMode; error?: string | null;
  listAt?: string; // imports were read up to here
  fullAt?: string; // last full comparison
  did?: Record<string, number>;
  halt?: { at: string; orderName: string; why: string } | null;
}
export async function getShipFromState(): Promise<ShipFromState> {
  return ((await prisma.appConfig.findUnique({ where: { key: STATE_KEY } }))?.value ?? {}) as ShipFromState;
}
async function saveState(s: ShipFromState) {
  const value = s as unknown as Prisma.InputJsonValue;
  await prisma.appConfig.upsert({ where: { key: STATE_KEY }, create: { key: STATE_KEY, value }, update: { value } });
}

const ORDER = {
  id: true, orderName: true, storeCode: true, isPickup: true, status: true, displayShippingMethod: true, shipState: true, lineItems: true,
  routeOffice: true, shadowOffice: true, printCenter: true, printCenterAt: true,
  sheets: { select: { machine: true, printedAt: true } },
} as const;

async function machineWarehouses(): Promise<Map<string, string>> {
  const rows = await prisma.stockWarehouse.findMany({ where: { active: true }, select: { name: true, machines: true } });
  const out = new Map<string, string>();
  for (const w of rows) for (const m of (Array.isArray(w.machines) ? w.machines : []) as { name?: string }[]) if (m?.name) out.set(m.name, w.name);
  return out;
}

/**
 * Step 1 — which orders need a look: every open shipping order with an assignment (in a dry
 * run also the ones the engine only shadowed), compared with its row. A row is made or reset
 * to WAITING when the wanted office is new; nothing is asked of ShipStation here.
 */
async function reconcile(cfg: RoutingConfig, mode: ShipFromMode, now: Date, changedSince: Date | null): Promise<void> {
  const since = new Date(now.getTime() - LOOK_BACK_DAYS * 86_400_000);
  const assigned: Prisma.OrderWhereInput[] = [{ routeOffice: { not: null } }];
  if (mode === "DRY") assigned.push({ shadowOffice: { not: null } });
  const orders = await prisma.order.findMany({
    where: {
      isPickup: false, createdAt: { gte: since },
      OR: [{ status: "NEW", OR: assigned }, { status: "CANCELLED", routeOffice: { not: null } }],
      // between full comparisons: only orders that changed (assignment, dispatch, cancellation) or had a sheet printed
      ...(changedSince ? { AND: [{ OR: [{ updatedAt: { gte: changedSince } }, { sheets: { some: { updatedAt: { gte: changedSince } } } }] }] } : {}),
    },
    select: ORDER,
  });
  if (!orders.length) return;
  const rows = new Map((await prisma.shipFromSync.findMany({ where: { orderId: { in: orders.map((o) => o.id) } } })).map((r) => [r.orderId, r]));
  const wh = await machineWarehouses();
  for (const o of orders) {
    const row = rows.get(o.id);
    if (o.status === "CANCELLED") {
      if (row && (row.state === "WAITING" || row.state === "MISSING" || row.state === "ERROR")) {
        await prisma.shipFromSync.update({ where: { id: row.id }, data: { state: "SKIPPED", note: "order cancelled" } });
      }
      continue;
    }
    // a dry run also follows what the engine would have decided; a real run only real assignments
    const real = !!o.routeOffice;
    const want = wantedOffice({ ...o, routeOffice: o.routeOffice ?? (mode === "DRY" ? o.shadowOffice : null) }, cfg, (m) => machineOffice(m, wh));
    if (!want) continue;
    if (!row) {
      if (want === "TEXAS") continue; // Texas orders are left as they are
      await prisma.shipFromSync.create({ data: { orderId: o.id, orderName: o.orderName, storeCode: o.storeCode, office: want, state: "WAITING", real, firstAt: now, nextAt: now } });
      continue;
    }
    if (row.state === "DRY") {
      if (!(mode === "ON" && real)) continue; // a dry-run line is kept as it was written, until the writer is really on
    } else {
      if (row.office === want && row.real === real) continue;
      if (!real && row.real) continue; // a real row is never downgraded by a shadow reading
    }
    await prisma.shipFromSync.update({ where: { id: row.id }, data: { office: want, real, state: "WAITING", note: null, tries: 0, reverts: 0, nextAt: now } });
  }
}

const later = (now: Date, ms: number) => new Date(now.getTime() + ms);
type RowUpdate = Prisma.ShipFromSyncUpdateInput;

/**
 * Step 2 — one row: find the order in ShipStation (or take the one just seen among the
 * imports), write if needed, check the write. `otStatus` is the order's status here.
 */
async function handle(row: ShipFromSync, cfg: RoutingConfig, mode: ShipFromMode, acc: Account, now: Date, otStatus: string | null, known?: SsOrder): Promise<{ update: RowUpdate; halt?: string }> {
  const name = (id: number | null) => (id == null ? "no ship-from" : acc.warehouses.find((w) => w.warehouseId === id)?.warehouseName.trim() ?? `location ${id}`);
  const target = row.office === "TEXAS" ? row.prevWarehouse : cfg.shipFrom.warehouses[row.office as RoutedOffice] ?? null;
  if (row.office === "TEXAS" && target == null) return { update: { state: "OK", note: "back with Texas; the ship-from was never changed" } };
  if (target == null) return { update: { state: "ERROR", note: `no ShipStation ship-from location is chosen for ${row.office}`, nextAt: later(now, 30 * MIN) } };
  if (!acc.warehouses.some((w) => w.warehouseId === target)) {
    return { update: { state: "ERROR", note: `ship-from location ${target} is not in the ShipStation account any more`, nextAt: later(now, 30 * MIN) } };
  }

  // The second look at an order we wrote: is the address still ours?
  let order: SsOrder | null = null;
  if (row.state === "WRITTEN" && row.ssOrderId) {
    order = await ssCall<SsOrder>("GET", `/orders/${row.ssOrderId}`);
    if (order.orderStatus === "shipped" || (order.advancedOptions?.warehouseId ?? null) === target) {
      const p = planWrite(order, target, name);
      // our own write, seen again: say what was changed, not just what is there now
      const ours = order.orderStatus !== "shipped" && row.wroteWarehouse === target ? `${row.prevWarehouse === target ? "back to " + name(target) : name(row.prevWarehouse) + " → " + name(target)}, still there at the second look` : null;
      return { update: { state: p.action === "none" ? p.state : "OK", note: p.action === "none" ? (p.state === "OK" && ours ? ours : p.note) : null, checkedAt: now } };
    }
    if (row.reverts >= 1) {
      return { update: { state: "ERROR", reverts: row.reverts + 1, checkedAt: now, nextAt: later(now, 24 * 60 * MIN), note: `ShipStation keeps putting ${name(order.advancedOptions?.warehouseId ?? null)} back (a rule or the store sync); choose ${name(target)} by hand` } };
    }
    // put back once by something else: fall through and write it again
  } else if (known) {
    order = known;
  } else {
    const found = await ssCall<{ orders: SsOrder[] }>("GET", `/orders?orderNumber=${encodeURIComponent(bare(row.orderName))}&pageSize=100`);
    const picked = pickOrder(found.orders ?? [], row.orderName, storeIdsOf(acc, row.storeCode));
    if (picked.kind === "none") {
      const fresh = now.getTime() - row.firstAt.getTime() < FIND_FOR_MS;
      return { update: fresh ? { state: "WAITING", note: "not in ShipStation yet (it fetches the stores' orders every few hours)", nextAt: later(now, 15 * MIN) } : { state: "MISSING", note: `not in ShipStation ${Math.round((now.getTime() - row.firstAt.getTime()) / 3600_000)} h after it was assigned`, tries: row.tries + 1, nextAt: later(now, 60 * MIN) } };
    }
    if (picked.kind === "many") return { update: { state: "AMBIGUOUS", note: `${picked.n} ShipStation orders have this number`, nextAt: later(now, 6 * 60 * MIN) } };
    order = picked.order;
  }

  const plan = planWrite(order, target, name);
  const seen: RowUpdate = { ssOrderId: String(order.orderId), checkedAt: now };
  if (plan.action === "none") return { update: { ...seen, state: plan.state, note: plan.note, ...(plan.state === "AMBIGUOUS" ? { nextAt: later(now, 6 * 60 * MIN) } : {}) } };
  const change = `${name(plan.from)} → ${name(target)}`;
  // Texas buys its labels in Shopify: an order fulfilled there stays "awaiting shipment" in ShipStation for good
  if (otStatus === "FULFILLED") return { update: { ...seen, state: "LOCKED", note: `fulfilled before the ship-from could be set (ShipStation still shows ${name(plan.from)})` } };
  if (otStatus === "CANCELLED") return { update: { ...seen, state: "SKIPPED", note: "order cancelled" } };
  if (mode !== "ON" || !row.real) return { update: { ...seen, state: "DRY", note: `would change ${change}` } };

  await ssCall<unknown>("POST", "/orders/createorder", plan.body);
  const after = await ssCall<SsOrder>("GET", `/orders/${order.orderId}`);
  const other = unexpectedChanges(order, after);
  const took = (after.advancedOptions?.warehouseId ?? null) === target;
  const wrote: RowUpdate = { ...seen, wroteWarehouse: target, writtenAt: now, ...(row.prevWarehouse == null && row.office !== "TEXAS" ? { prevWarehouse: plan.from } : {}) };
  if (other.length) {
    const why = `the write changed more than the ship-from: ${other.slice(0, 8).join(", ")}`;
    return { update: { ...wrote, state: "ERROR", note: why, nextAt: later(now, 24 * 60 * MIN) }, halt: why };
  }
  if (!took) return { update: { ...seen, state: "ERROR", note: `ShipStation did not take the change (${change})`, tries: row.tries + 1, nextAt: later(now, Math.min(120, 10 * (row.tries + 1)) * MIN) } };
  return { update: { ...wrote, state: "WRITTEN", note: change, reverts: row.state === "WRITTEN" ? row.reverts + 1 : row.reverts, nextAt: later(now, 10 * MIN) } };
}

const storeIdsOf = (acc: Account, storeCode: string) => acc.stores.filter((s) => ssStoreCodeOfName(s.storeName) === storeCode).map((s) => s.storeId);
const ssTime = (d: Date) => DateTime.fromJSDate(d).setZone(SS_TZ).toFormat("yyyy-MM-dd HH:mm:ss");

/** The orders ShipStation imported since `since` (one call; 500 is far more than a batch). */
async function recentImports(since: Date): Promise<SsOrder[]> {
  const d = await ssCall<{ orders: SsOrder[] }>("GET", `/orders?createDateStart=${encodeURIComponent(ssTime(since))}&sortBy=CreateDate&sortDir=DESC&pageSize=500`);
  return d.orders ?? [];
}

let running = false;
/**
 * One pass: (1) compare orders with their rows, (2) handle the waiting orders ShipStation has
 * just imported, (3) `limit` due rows, oldest first. At most three ShipStation calls a row;
 * the account allows 40 a minute and the label reader shares them.
 */
export async function syncShipFrom(opts: { limit?: number; now?: Date; full?: boolean } = {}): Promise<ShipFromState> {
  if (running) return getShipFromState();
  running = true;
  const now = opts.now ?? new Date();
  const prev = await getShipFromState();
  const state: ShipFromState = { halt: prev.halt ?? null, at: now.toISOString(), did: {}, error: null };
  let save = true;
  try {
    let cfg = await getRoutingConfig(0);
    const mode = effectiveMode(cfg);
    state.mode = mode;
    if (mode === "OFF") { save = false; return prev; }
    if (!ssConfigured()) { state.error = "ShipStation keys are not set on this server"; return state; }
    const full = !!opts.full || !prev.fullAt || now.getTime() - Date.parse(prev.fullAt) >= FULL_EVERY_MS || now.getTime() < Date.parse(prev.fullAt);
    await reconcile(cfg, mode, now, full || !prev.at ? null : new Date(Math.min(now.getTime(), Date.parse(prev.at)) - 2 * MIN));
    state.fullAt = full ? now.toISOString() : prev.fullAt;
    state.listAt = prev.listAt;

    const horizon = new Date(now.getTime() - LOOK_BACK_DAYS * 86_400_000);
    const run = async (row: ShipFromSync, acc: Account, status: string | null, known?: SsOrder): Promise<boolean> => {
      let out: { update: RowUpdate; halt?: string };
      try {
        out = await handle(row, cfg, mode, acc, now, status, known);
      } catch (e) {
        const msg = (e as Error).message.slice(0, 250);
        if (e instanceof SsError && (e.status === 401 || e.status === 429)) { state.error = msg; return false; } // nothing else will work either
        out = { update: { state: "ERROR", note: msg, tries: row.tries + 1, nextAt: later(now, Math.min(120, 5 * (row.tries + 1)) * MIN) } };
      }
      await prisma.shipFromSync.update({ where: { id: row.id }, data: out.update });
      const st = String(out.update.state ?? row.state);
      state.did![st] = (state.did![st] ?? 0) + 1;
      if (!out.halt) return true;
      // Something other than the address changed: stop writing until a person has looked.
      cfg = await saveShipFromSettings((c) => ({ ...c, mode: "OFF" }));
      state.halt = { at: now.toISOString(), orderName: row.orderName, why: out.halt };
      state.mode = "OFF";
      console.error(`Ship-from writer STOPPED at ${row.orderName}: ${out.halt}`);
      return false;
    };
    const statusOf = async (rows: ShipFromSync[]) => new Map((await prisma.order.findMany({ where: { id: { in: rows.map((r) => r.orderId) } }, select: { id: true, status: true } })).map((o) => [o.id, o.status as string]));

    // (2) the waiting orders among what ShipStation has just imported
    const waiting = await prisma.shipFromSync.findMany({ where: { state: { in: ["WAITING", "MISSING"] }, firstAt: { gte: horizon } } });
    const handled = new Set<string>();
    if (waiting.length) {
      const acc = await ssAccount();
      const last = prev.listAt ? Date.parse(prev.listAt) : 0;
      const since = new Date(Math.max(Math.min(last, now.getTime()) - 3 * MIN, now.getTime() - 30 * MIN));
      let imported: SsOrder[] = [];
      try { imported = await recentImports(since); state.listAt = now.toISOString(); }
      catch (e) { state.error = (e as Error).message.slice(0, 250); if (e instanceof SsError && (e.status === 401 || e.status === 429)) return state; }
      if (imported.length) {
        const status = await statusOf(waiting);
        for (const row of waiting) {
          const picked = pickOrder(imported, row.orderName, storeIdsOf(acc, row.storeCode));
          if (picked.kind !== "one") continue; // several: the look-up by number below decides
          handled.add(row.id);
          if (!(await run(row, acc, status.get(row.orderId) ?? null, picked.order))) return state;
        }
      }
    }

    // (3) rows that are due: first look-ups, the second check of a write, retries
    const due = (await prisma.shipFromSync.findMany({
      where: { nextAt: { lte: now }, firstAt: { gte: horizon }, state: { in: ["WAITING", "WRITTEN", "MISSING", "ERROR", "AMBIGUOUS"] } },
      orderBy: { nextAt: "asc" }, take: (opts.limit ?? 8) + handled.size,
    })).filter((r) => !handled.has(r.id)).slice(0, opts.limit ?? 8);
    if (!due.length) return state;
    const acc = await ssAccount();
    const status = await statusOf(due);
    for (const row of due) if (!(await run(row, acc, status.get(row.orderId) ?? null))) break;
    return state;
  } catch (e) {
    state.error = (e as Error).message.slice(0, 300);
    return state;
  } finally {
    if (save) await saveState(state).catch(() => undefined);
    running = false;
  }
}

// ── Store refresh ────────────────────────────────────────────────────────────
// ShipStation fetches new orders from the stores only every few hours by itself. With
// `shipFrom.refreshMinutes` set, this asks it to fetch now, that often — the same thing as
// pressing the refresh button in ShipStation, for every store of the account at once. It
// changes no order; it has its own setting and does not depend on the writer's mode, but like
// every call that is not a read it needs the server switch (ROUTING_ALLOW_SHIPFROM=1).
const REFRESH_KEY = "routingStoreRefresh";
export interface RefreshState { at?: string; ok?: boolean; message?: string }
export async function getRefreshState(): Promise<RefreshState> {
  return ((await prisma.appConfig.findUnique({ where: { key: REFRESH_KEY } }))?.value ?? {}) as RefreshState;
}
let refreshing = false;
export async function refreshStores(opts: { now?: Date; force?: boolean } = {}): Promise<RefreshState | null> {
  const cfg = await getRoutingConfig();
  const every = cfg.shipFrom.refreshMinutes;
  if (!every || !shipFromWriteAllowed() || !ssConfigured() || refreshing) return null;
  const now = opts.now ?? new Date();
  const prev = await getRefreshState();
  const last = prev.at ? Date.parse(prev.at) : 0;
  if (!opts.force && last <= now.getTime() && now.getTime() - last < every * MIN) return null;
  refreshing = true;
  let next: RefreshState;
  try {
    const r = await ssCall<{ success?: boolean; message?: string }>("POST", "/stores/refreshstore", {});
    next = { at: now.toISOString(), ok: r.success !== false, message: String(r.message ?? "").slice(0, 200) };
  } catch (e) {
    next = { at: now.toISOString(), ok: false, message: (e as Error).message.slice(0, 200) };
  } finally { refreshing = false; }
  const value = next as unknown as Prisma.InputJsonValue;
  await prisma.appConfig.upsert({ where: { key: REFRESH_KEY }, create: { key: REFRESH_KEY, value }, update: { value } });
  return next;
}

/** Admin: the halt note is cleared when a person switches the writer on again. */
export async function clearShipFromHalt(): Promise<void> {
  const s = await getShipFromState();
  if (s.halt) await saveState({ ...s, halt: null });
}

/** Admin › Routing: counts, the rows a person should look at, the latest writes. */
export async function shipFromOverview() {
  const since = new Date(Date.now() - LOOK_BACK_DAYS * 86_400_000);
  const [counts, attention, recent] = await Promise.all([
    prisma.shipFromSync.groupBy({ by: ["state"], where: { firstAt: { gte: since } }, _count: true }),
    prisma.shipFromSync.findMany({ where: { firstAt: { gte: since }, state: { in: ["MISSING", "AMBIGUOUS", "LOCKED", "ERROR"] } }, orderBy: { updatedAt: "desc" }, take: 100 }),
    prisma.shipFromSync.findMany({ where: { state: { in: ["WRITTEN", "OK", "DRY"] } }, orderBy: { updatedAt: "desc" }, take: 30 }),
  ]);
  const slim = (r: ShipFromSync) => ({ id: r.id, orderName: r.orderName, storeCode: r.storeCode, office: r.office, state: r.state, note: r.note, real: r.real, firstAt: r.firstAt, writtenAt: r.writtenAt, updatedAt: r.updatedAt });
  return { counts: Object.fromEntries(counts.map((c) => [c.state, c._count])), attention: attention.map(slim), recent: recent.map(slim) };
}
