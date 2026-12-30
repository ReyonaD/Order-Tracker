// Keeps the price table fed while routing is on (SHADOW or LIVE): new ShipStation labels
// every 10 minutes, Shopify label costs every 3 hours. Idle while routing is OFF.
// Also, every 30 seconds: the store-refresh request (when an interval is set) and the
// ship-from writer (while its own switch is not OFF).
import { Prisma } from "@prisma/client";
import { DateTime } from "luxon";
import { prisma } from "../db";
import { shopifyLabelStores, ssShopifyConfigured, syncShipStationLabels, syncShopifyLabels } from "./labelPrices";
import { resetPriceTable } from "./priceTable";
import { getRoutingConfig } from "./routingStore";
import { refreshStores, syncShipFrom } from "./shipFrom";

const STATE_KEY = "routingSync";
const BACKFILL_DAYS = 90;
const SS_EVERY_MS = 10 * 60_000;
const SHOPIFY_EVERY_MS = 3 * 3600_000;

export interface SyncState { shipstationAt?: string; shopifyAt?: string; errors?: Record<string, string>; counts?: Record<string, number> }
export async function getSyncState(): Promise<SyncState> {
  return ((await prisma.appConfig.findUnique({ where: { key: STATE_KEY } }))?.value ?? {}) as SyncState;
}
async function saveState(s: SyncState) {
  const value = s as unknown as Prisma.InputJsonValue;
  await prisma.appConfig.upsert({ where: { key: STATE_KEY }, create: { key: STATE_KEY, value }, update: { value } });
}

/** Days to read back: the usual overlap, plus however long ago the last read was (never read = everything). */
function lookBack(lastAt: string | undefined, overlapDays: number): number {
  if (!lastAt) return BACKFILL_DAYS;
  const gap = Math.max(0, DateTime.now().diff(DateTime.fromISO(lastAt), "days").days);
  return Math.min(BACKFILL_DAYS, Math.ceil(gap) + overlapDays);
}

let running = false;
/** One pass: whatever is due. `force` ignores the timers (Admin "sync now"). */
export async function syncLabels(force = false): Promise<SyncState> {
  if (running) return getSyncState();
  running = true;
  try {
    const state = await getSyncState();
    const errors: Record<string, string> = {};
    const counts: Record<string, number> = { ...(state.counts ?? {}) };
    const now = DateTime.now();
    const due = (at: string | undefined, every: number) => force || !at || now.toMillis() - DateTime.fromISO(at).toMillis() >= every;
    const empty = (await prisma.labelPrice.count()) === 0;

    if (ssShopifyConfigured() && due(state.shipstationAt, SS_EVERY_MS)) {
      try {
        // A week back each time: a label voided after it was bought is picked up too.
        counts.shipstation = await syncShipStationLabels(now.minus({ days: empty ? BACKFILL_DAYS : lookBack(state.shipstationAt, 7) }));
        state.shipstationAt = now.toISO() as string;
      } catch (e) { errors.shipstation = (e as Error).message.slice(0, 300); }
    }
    if (due(state.shopifyAt, SHOPIFY_EVERY_MS)) {
      let ok = true;
      for (const store of shopifyLabelStores()) {
        try {
          const first = (await prisma.labelPrice.count({ where: { source: "shopify", storeCode: store } })) === 0;
          counts[`shopify ${store}`] = await syncShopifyLabels(store, now.minus({ days: first ? BACKFILL_DAYS : lookBack(state.shopifyAt, 14) }));
        } catch (e) { ok = false; errors[`shopify ${store}`] = (e as Error).message.slice(0, 300); }
      }
      if (ok) state.shopifyAt = now.toISO() as string;
    }
    const next = { ...state, errors, counts };
    await saveState(next);
    resetPriceTable();
    return next;
  } finally {
    running = false;
  }
}

let started = false;
export function startRoutingJobs() {
  if (started) return;
  started = true;
  const tick = async () => {
    try {
      if ((await getRoutingConfig()).mode !== "OFF") await syncLabels();
    } catch (e) { console.error("Routing label sync:", (e as Error).message); }
  };
  setTimeout(tick, 20_000).unref();
  setInterval(tick, 60_000).unref();
  // The ship-from writer has its own switch (it also serves orders an admin or the dispatcher
  // moved while the engine only records) and a shorter beat: an order should get its address
  // within half a minute of ShipStation importing it, before anyone buys the label.
  const shipFrom = async () => {
    try {
      await refreshStores(); // does nothing unless a refresh interval is set and it is due
      if ((await getRoutingConfig()).shipFrom.mode !== "OFF") await syncShipFrom();
    } catch (e) { console.error("Ship-from writer:", (e as Error).message); }
  };
  setTimeout(shipFrom, 35_000).unref();
  setInterval(shipFrom, 30_000).unref();
}
