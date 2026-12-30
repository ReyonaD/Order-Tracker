// The price table behind routing rule K7: "what would this label cost from each office?"
// Answered from paid labels (LabelPrice) only. A cell is
//   channel (Texas buys on Shopify Shipping; Detroit and Nashville share one ShipStation UPS
//   account, so they share cells) × service × zone × weight tier × business/home address
// and its price is the median of what was paid there recently. Recent labels win, so a
// carrier price change shows up within days; thin cells fall back step by step and the
// answer says which step was used. No estimate (null) means "don't route on price".
import { prisma } from "../db";
import { OFFICE_ORIGIN, Office, Service, storeOrigin } from "./labelPrices";
import { zoneOf } from "./zones";

export type Channel = "shopify" | "shipstation";
export const channelOf = (office: Office): Channel => (office === "TEXAS" ? "shopify" : "shipstation");

export interface LabelRow {
  channel: Channel;
  service: Service;
  zone: number;
  tier: number;
  biz: boolean | null;
  zip: string | null; // destination ZIP
  cost: number;
  t: number; // label time, ms
}

// Upper edge (lb) of each weight tier. Carriers bill per started pound; above 5 lb our
// labels are too few for a cell per pound.
export const TIERS = [1, 2, 3, 4, 5, 7, 10, 15, 20, 30, 50, 70, 150];
export const weightTier = (lb: number) => TIERS.find((t) => lb <= t + 1e-9) ?? TIERS[TIERS.length - 1];

// Look-back windows, newest first: [days, labels needed]. A window with enough labels wins,
// so a busy cell follows a price change within two weeks. A thin cell waits for more
// labels: the median of a handful is a coin toss between a plain and a surcharged label.
export const WINDOWS: [number, number][] = [[14, 12], [30, 8], [60, 6]];
export const LONG_DAYS = 60;
const MIN_LONG = 6;
const ZIP_DAYS = 120;
const DAY = 86_400_000;

export interface Estimate {
  price: number; // cell price + zipExtra
  n: number; // labels behind the cell price
  zipExtra: number; // what labels to this ZIP usually cost on top (delivery-area surcharges)
  level: string; // cell14 | cell30 | cell60 | anyAddr14 | anyAddr30 | anyAddr60 | nearWeight | zoneFit
  zone: number;
  tier: number;
}

export interface PriceQuery {
  office: Office;
  service: Service;
  destZip: string | null | undefined;
  weightLb: number;
  biz?: boolean | null;
  storeCode?: string; // Texas labels start from the store's own office (Cheetah = Fort Worth)
}

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const key = (c: Channel, s: Service, zone: number, tier: number) => `${c}|${s}|${zone}|${tier}`;

export class PriceTable {
  private cells = new Map<string, LabelRow[]>();
  private byZip = new Map<string, LabelRow[]>();
  readonly size: number;

  constructor(rows: LabelRow[]) {
    this.size = rows.length;
    const push = (m: Map<string, LabelRow[]>, k: string, r: LabelRow) => {
      const list = m.get(k);
      if (list) list.push(r);
      else m.set(k, [r]);
    };
    for (const r of rows) {
      push(this.cells, key(r.channel, r.service, r.zone, r.tier), r);
      if (r.zip) push(this.byZip, r.zip, r);
    }
  }

  /** Origin ZIP a label from `office` would start from. */
  static origin(office: Office, storeCode?: string): string {
    return office === "TEXAS" && storeCode ? storeOrigin(storeCode) : OFFICE_ORIGIN[office];
  }

  /** Costs in one cell during [asOf - days, asOf); `biz` undefined = any address type. */
  private costs(c: Channel, s: Service, zone: number, tier: number, asOf: number, days: number, biz?: boolean): number[] {
    const from = asOf - days * DAY;
    const out: number[] = [];
    for (const r of this.cells.get(key(c, s, zone, tier)) ?? []) {
      if (r.t >= from && r.t < asOf && (biz === undefined || r.biz === biz)) out.push(r.cost);
    }
    return out;
  }

  /** Price of one label, using only labels bought before `asOf`. */
  estimate(q: PriceQuery, asOf: number = Date.now()): Estimate | null {
    if (q.service === "other" || !(q.weightLb > 0)) return null;
    const zone = zoneOf(PriceTable.origin(q.office, q.storeCode), q.destZip);
    if (zone == null) return null;
    const cell = { channel: channelOf(q.office), service: q.service, zone, tier: weightTier(q.weightLb), biz: q.biz ?? null };
    return this.withZip(this.estimateCell(cell, asOf), q.destZip ?? null, q.service, asOf);
  }

  /**
   * Some ZIPs always cost more (carrier delivery-area surcharges), whichever office ships.
   * If earlier labels to this ZIP ran above their own cell price, add that much. It is the
   * same amount for every office, so it never changes which office is cheapest; it only
   * makes the estimate comparable with what will really be paid.
   */
  withZip(e: Estimate | null, zip: string | null, service: Service, asOf: number): Estimate | null {
    if (!e || !zip) return e;
    const from = asOf - ZIP_DAYS * DAY;
    const extra: number[] = [];
    for (const r of this.byZip.get(zip) ?? []) {
      if (r.t < from || r.t >= asOf || (r.service === "ground") !== (service === "ground")) continue;
      const base = this.estimateCell(r, asOf);
      if (base) extra.push(r.cost - base.price);
    }
    if (extra.length < 2) return e;
    const zipExtra = Math.max(0, Math.round(median(extra) * 100) / 100);
    return zipExtra ? { ...e, price: Math.round((e.price + zipExtra) * 100) / 100, zipExtra } : e;
  }

  /** Same, for a cell that is already known (zone and weight tier worked out by the caller). */
  estimateCell(q: Pick<LabelRow, "channel" | "service" | "zone" | "tier" | "biz">, asOf: number): Estimate | null {
    const { channel: c, zone, tier } = q;
    const hit = (level: string, xs: number[], min: number, t = tier): Estimate | null =>
      xs.length >= min ? { price: Math.round(median(xs) * 100) / 100, n: xs.length, zipExtra: 0, level, zone, tier: t } : null;

    if (q.biz != null) {
      for (const [days, min] of WINDOWS) {
        const a = hit(`cell${days}`, this.costs(c, q.service, zone, tier, asOf, days, q.biz), min);
        if (a) return a;
      }
    }
    for (const [days, min] of WINDOWS) {
      const b = hit(`anyAddr${days}`, this.costs(c, q.service, zone, tier, asOf, days), min);
      if (b) return b;
    }
    // Neighbouring weight tier in the same zone: close enough for light parcels, where a
    // pound more or less moves the price by cents.
    const i = TIERS.indexOf(tier);
    for (const j of [i - 1, i + 1]) {
      if (j < 0 || j >= TIERS.length) continue;
      const n = hit("nearWeight", this.costs(c, q.service, zone, TIERS[j], asOf, LONG_DAYS), MIN_LONG, tier);
      if (n) return n;
    }
    return this.zoneFit(c, q.service, zone, tier, asOf);
  }

  /**
   * Heavier parcels are rare, so their own cells are empty. Carrier prices rise about
   * evenly per pound within a zone: draw that line through the zone's labels (median of
   * the slopes between weight tiers — a few surcharged labels do not bend it) and read the
   * price off it. Never further out than twice the heaviest label seen in the zone.
   */
  private zoneFit(c: Channel, s: Service, zone: number, tier: number, asOf: number): Estimate | null {
    const from = asOf - LONG_DAYS * DAY;
    const pts: [number, number][] = [];
    for (const t of TIERS) {
      for (const r of this.cells.get(key(c, s, zone, t)) ?? []) if (r.t >= from && r.t < asOf) pts.push([t, r.cost]);
    }
    const tiers = [...new Set(pts.map((p) => p[0]))];
    if (pts.length < 8 || tiers.length < 3 || tier > 2 * Math.max(...tiers)) return null;
    const med = new Map(tiers.map((t) => [t, median(pts.filter((p) => p[0] === t).map((p) => p[1]))]));
    const slopes: number[] = [];
    for (const a of tiers) for (const b of tiers) if (b > a) slopes.push(((med.get(b) as number) - (med.get(a) as number)) / (b - a));
    const slope = Math.max(0, median(slopes));
    const intercept = median(pts.map(([t, cost]) => cost - slope * t));
    return { price: Math.round((intercept + slope * tier) * 100) / 100, n: pts.length, zipExtra: 0, level: "zoneFit", zone, tier };
  }
}

/** Rows the table is built from: real, non-voided labels of the three offices' channels. */
export async function loadLabelRows(sinceDays = ZIP_DAYS + 5): Promise<LabelRow[]> {
  const rows = await prisma.labelPrice.findMany({
    where: {
      voided: false,
      cost: { gt: 0 },
      zone: { not: null },
      weightLb: { gt: 0 },
      service: { in: ["ground", "2day", "nextday"] },
      labelDate: { gte: new Date(Date.now() - sinceDays * DAY) },
      OR: [
        { source: "shopify", office: "TEXAS" },
        { source: "shipstation", office: { in: ["DETROIT", "NASHVILLE"] } },
      ],
    },
    select: { source: true, service: true, zone: true, weightLb: true, destBiz: true, destZip: true, cost: true, labelDate: true },
  });
  return rows.map((r) => ({
    channel: r.source as Channel,
    service: r.service as Service,
    zone: r.zone as number,
    tier: weightTier(r.weightLb as number),
    biz: r.destBiz,
    zip: r.destZip,
    cost: r.cost,
    t: r.labelDate.getTime(),
  }));
}

let cached: { table: PriceTable; at: number } | null = null;
/** The current table; rebuilt from LabelPrice at most every 10 minutes. */
export async function priceTable(maxAgeMs = 10 * 60_000): Promise<PriceTable> {
  if (!cached || Date.now() - cached.at > maxAgeMs) cached = { table: new PriceTable(await loadLabelRows()), at: Date.now() };
  return cached.table;
}
export const resetPriceTable = () => { cached = null; };
