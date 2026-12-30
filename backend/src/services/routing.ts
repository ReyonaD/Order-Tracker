// Routing engine: which office should print and ship a SHIPPING order — Texas (Dallas,
// Mesquite, Fort Worth, Houston together), Detroit or Nashville? Rules K0–K10 of
// docs/routing-plan.md §3.1, first match wins. The heart is K7: the office whose label is
// cheapest, if that saves at least `minSaving` over the store's own (default) office.
//
// This file is pure: no database, no clock, no network. Prices, quota usage and the weight
// guess come in through RoutingContext, so the live hook, the shadow log and the simulator
// run exactly the same code and it can be unit-tested (tests/routing.test.ts).
import { DateTime } from "luxon";
import { GARMENT, classifyItem, itemLength } from "./lineItemMeasures";
import { OFFICE_ORIGIN, Office, Service, normService } from "./labelPrices";
import { zipMiles } from "./zones";
import type { Estimate, PriceQuery } from "./priceTable";

/** Estimated prices this close ($) are treated as equal; the nearer office wins. */
export const PRICE_TIE = 0.1;

export type RoutedOffice = "DETROIT" | "NASHVILLE";
export const ROUTED_OFFICES: RoutedOffice[] = ["DETROIT", "NASHVILLE"];
export const OFFICE_TZ: Record<Office, string> = {
  TEXAS: "America/Chicago",
  DETROIT: "America/Detroit",
  NASHVILLE: "America/Chicago",
};

export interface OfficeConfig {
  enabled: boolean; // may receive orders from other offices
  paused: boolean; // manual stop (machine down, no staff): nothing new is routed here
  expressCutoffHour: number; // office-local hour; Next Day / Second Day orders from this hour on stay at their default office
  cutoffHour: number; // office-local hour; a Ground order from this hour on counts for the next working day
  workDays: number[]; // ISO weekdays the office prints: 1 = Monday … 7 = Sunday
  holidays: string[]; // "2026-12-25"
  uvOpen: boolean;
  capDtf: number | null; // inches of engine-assigned shipping orders per production day; null = no ceiling
  capUv: number | null;
  maxOrderInches: number | null; // K6; null = off
  states: string[]; // fallback when the price table cannot price the order
}

export interface RoutingConfig {
  mode: "OFF" | "SHADOW" | "LIVE";
  // LIVE only: orders placed before this moment keep their home office, so an order whose
  // files were already put somewhere by hand is never split. Set when LIVE is switched on.
  liveSince: string | null;
  // File distribution (plan §3.2): DTF Monitor moves the files uploaded to the entry folder
  // into <office>/<type>. Its own switch — it also runs before the engine goes live, when
  // only pickup and type rules place files (stages D1, D2).
  distributor: boolean;
  stores: string[]; // store codes in scope; empty = every store
  minSaving: number; // $ — below this the order stays at its default office
  texasExpressCutoffHour: number;
  // Parcel weight from print length: baseLb + lbPerInch × inches. Measured on carefully
  // weighed parcels up to 600 in (22 in film ≈ 1.8 g per inch incl. ink and powder).
  weight: { baseLb: number; lbPerInch: number };
  offices: Record<RoutedOffice, OfficeConfig>;
  // Ship-from writer (plan §3.3, services/shipFrom.ts): sets the ShipStation ship-from location
  // of orders assigned to Detroit / Nashville. Its own switch: OFF, DRY (says what it would
  // do, writes nothing) or ON. `warehouses` = ShipStation's id of each office's location.
  // `refreshMinutes`: ask ShipStation to fetch the stores' new orders this often (it does so by
  // itself only about every 2 h 40 min); null = leave it to ShipStation.
  shipFrom: { mode: "OFF" | "DRY" | "ON"; warehouses: Record<RoutedOffice, number | null>; refreshMinutes: number | null };
}

const office = (states: string[]): OfficeConfig => ({
  enabled: true, paused: false, expressCutoffHour: 16, cutoffHour: 16, workDays: [1, 2, 3, 4, 5, 6],
  holidays: [], uvOpen: true, capDtf: null, capUv: null, maxOrderInches: null, states,
});
export const DEFAULT_ROUTING: RoutingConfig = {
  mode: "OFF",
  liveSince: null,
  distributor: false,
  stores: [],
  minSaving: 0.5,
  texasExpressCutoffHour: 16,
  weight: { baseLb: 0.07, lbPerInch: 0.0039 },
  offices: {
    DETROIT: office(["MI", "OH", "IN", "IL", "WI", "PA", "NY", "WV", "MN", "NJ", "CT", "MA", "NH", "RI", "VT", "ME", "MD", "DE", "DC"]),
    NASHVILLE: office(["KY", "TN", "GA", "AL", "NC", "SC", "VA", "MS", "FL"]),
  },
  shipFrom: { mode: "OFF", warehouses: { DETROIT: null, NASHVILLE: null }, refreshMinutes: null },
};

const hour = (v: unknown, d: number) => (typeof v === "number" && v >= 0 && v <= 24 ? Math.floor(v) : d);
const positive = (v: unknown, d: number) => (typeof v === "number" && isFinite(v) && v > 0 ? v : d);
const warehouseId = (v: unknown) => (typeof v === "number" && Number.isInteger(v) && v > 0 ? v : null);
const limit = (v: unknown) => (typeof v === "number" && isFinite(v) && v >= 0 ? v : null); // anything else = no ceiling
function cleanOffice(raw: unknown, d: OfficeConfig): OfficeConfig {
  const r = (raw && typeof raw === "object" ? raw : {}) as Partial<OfficeConfig>;
  const list = (v: unknown): unknown[] | null => (Array.isArray(v) ? v : null);
  return {
    enabled: typeof r.enabled === "boolean" ? r.enabled : d.enabled,
    paused: typeof r.paused === "boolean" ? r.paused : d.paused,
    expressCutoffHour: hour(r.expressCutoffHour, d.expressCutoffHour),
    cutoffHour: hour(r.cutoffHour, d.cutoffHour),
    workDays: list(r.workDays)?.filter((n): n is number => Number.isInteger(n) && (n as number) >= 1 && (n as number) <= 7) ?? d.workDays,
    holidays: list(r.holidays)?.filter((s): s is string => typeof s === "string" && /^\d{4}-\d\d-\d\d$/.test(s)) ?? d.holidays,
    uvOpen: typeof r.uvOpen === "boolean" ? r.uvOpen : d.uvOpen,
    capDtf: limit(r.capDtf),
    capUv: limit(r.capUv),
    maxOrderInches: limit(r.maxOrderInches),
    states: list(r.states)?.map((s) => String(s).trim().toUpperCase()).filter((s) => /^[A-Z]{2}$/.test(s)) ?? d.states,
  };
}

/** Stored settings (possibly partial, possibly older) laid over the defaults. */
export function normalizeRouting(raw: unknown): RoutingConfig {
  const r = (raw && typeof raw === "object" ? raw : {}) as Partial<RoutingConfig>;
  const offices = {} as Record<RoutedOffice, OfficeConfig>;
  for (const o of ROUTED_OFFICES) offices[o] = cleanOffice(r.offices?.[o], DEFAULT_ROUTING.offices[o]);
  return {
    mode: r.mode === "SHADOW" || r.mode === "LIVE" ? r.mode : "OFF",
    liveSince: typeof r.liveSince === "string" && !isNaN(Date.parse(r.liveSince)) ? r.liveSince : null,
    distributor: r.distributor === true,
    stores: Array.isArray(r.stores) ? r.stores.map((s) => String(s).trim().toUpperCase()).filter(Boolean) : [],
    minSaving: typeof r.minSaving === "number" && isFinite(r.minSaving) && r.minSaving >= 0 ? r.minSaving : DEFAULT_ROUTING.minSaving,
    texasExpressCutoffHour: hour(r.texasExpressCutoffHour, DEFAULT_ROUTING.texasExpressCutoffHour),
    weight: {
      baseLb: positive(r.weight?.baseLb, DEFAULT_ROUTING.weight.baseLb),
      lbPerInch: positive(r.weight?.lbPerInch, DEFAULT_ROUTING.weight.lbPerInch),
    },
    offices,
    shipFrom: {
      mode: r.shipFrom?.mode === "DRY" || r.shipFrom?.mode === "ON" ? r.shipFrom.mode : "OFF",
      warehouses: {
        DETROIT: warehouseId(r.shipFrom?.warehouses?.DETROIT),
        NASHVILLE: warehouseId(r.shipFrom?.warehouses?.NASHVILLE),
      },
      // 5 minutes at the least: a refresh takes ShipStation a while, and asking faster gains nothing
      refreshMinutes: typeof r.shipFrom?.refreshMinutes === "number" && r.shipFrom.refreshMinutes > 0 ? Math.min(240, Math.max(5, Math.round(r.shipFrom.refreshMinutes))) : null,
    },
  };
}

/**
 * The store's home office = where its shipping orders are printed today (plan §3.1).
 * Picasso follows the designers' "Ships from Detroit" habit: Detroit for customers in
 * Detroit's states, Texas otherwise.
 */
export function defaultOffice(storeCode: string, shipState: string | null, cfg: RoutingConfig): Office {
  if (storeCode === "INDIANA") return "DETROIT";
  if (storeCode === "MUSICCITY" || storeCode === "BOSTONIAN") return "NASHVILLE";
  if (storeCode === "PICASSO" && shipState && cfg.offices.DETROIT.states.includes(shipState)) return "DETROIT";
  return "TEXAS";
}

// ── What the engine needs to know about an order ─────────────────────────────
export interface OrderFacts {
  storeCode: string;
  isPickup: boolean;
  orderDate: Date;
  shippingMethod: string;
  shipState: string | null;
  shipZip: string | null;
  shipCountry: string | null;
  shipBiz: boolean | null;
  lineItems: unknown;
}

export interface Contents {
  dtfInches: number;
  uvInches: number;
  tshirt: boolean;
  special: string[]; // Sublimation / Sample / Color Chart
  other: string[]; // physical items we cannot place (supplies, unknown products)
}

// Lines that are not goods: tips, rush fees, manual invoices, shipping add-ons.
const NOT_GOODS = /^\s*tip\s*$|\bfee\b|\binvoice\b|shipping|protection|insurance|gift card/i;

/**
 * Like the order list's item types, but stricter where routing depends on it: a garment is
 * a garment even when its colour is "Pink" (the list's "ink" = supplies test would hide it),
 * and anything unrecognised is reported instead of ignored.
 */
export function orderContents(lineItems: unknown): Contents {
  const out: Contents = { dtfInches: 0, uvInches: 0, tshirt: false, special: [], other: [] };
  for (const li of (Array.isArray(lineItems) ? lineItems : []) as { name?: string; title?: string; variant_title?: string; quantity?: number }[]) {
    const text = `${li.name || ""} ${li.title || ""}`;
    if (!text.trim() || NOT_GOODS.test(li.title || li.name || "")) continue;
    const qty = li.quantity ?? 1;
    if (GARMENT.test(text.toLowerCase())) { out.tshirt = true; continue; }
    const type = classifyItem(text);
    if (type === "DTF") out.dtfInches += itemLength(li) * qty;
    else if (type === "UV") out.uvInches += itemLength(li) * qty;
    else if (type === "T-shirt") out.tshirt = true;
    else if (type) { if (!out.special.includes(type)) out.special.push(type); }
    else out.other.push((li.title || li.name || "").slice(0, 60));
  }
  return out;
}

// ── Decision ─────────────────────────────────────────────────────────────────
export interface RoutingContext {
  /** Price of one label from `office`, or null when the table cannot say. */
  price(q: PriceQuery): Estimate | null;
  /** Inches the engine already gave `office` for that production day. */
  usage(office: RoutedOffice, prodDay: string): { dtf: number; uv: number };
}

/**
 * Parcel weight from the print length. The same weight is used for every office, so the
 * comparison is like for like. (Label weights are not used for this: at every office many
 * heavy parcels were labelled with a default weight far below the real one.)
 */
export const parcelWeightLb = (inches: number, cfg: RoutingConfig) =>
  Math.max(0.2, Math.round((cfg.weight.baseLb + cfg.weight.lbPerInch * inches) * 100) / 100);

export interface Decision {
  office: Office;
  defaultOffice: Office;
  rule: string; // K0 … K10
  reason: string;
  saving: number | null; // $ per label vs. the default office; null = not priced
  prodDay: string | null; // quota bucket at `office` (Detroit / Nashville only)
  dtfInches: number;
  uvInches: number;
  detail: {
    service: Service;
    zip: string | null;
    state: string | null;
    biz: boolean | null;
    weightLb: number | null;
    prices: Partial<Record<Office, Estimate | null>>;
    candidate: Office | null; // office the price table (or the state list) pointed at
    byStateList: boolean;
  };
}

const iso = (d: DateTime) => d.toFormat("yyyy-MM-dd");
const isWorkDay = (d: DateTime, oc: OfficeConfig) => oc.workDays.includes(d.weekday) && !oc.holidays.includes(iso(d));
function nextWorkDay(from: DateTime, oc: OfficeConfig): DateTime {
  let d = from.plus({ days: 1 }).startOf("day");
  for (let i = 0; i < 14 && !isWorkDay(d, oc); i++) d = d.plus({ days: 1 });
  return d;
}
/**
 * The production day an order arriving at `local` (office time) belongs to. Sunday orders
 * are printed on Monday on top of that day's quota, so they have no bucket (null).
 */
export function productionDay(local: DateTime, oc: OfficeConfig): string | null {
  if (local.weekday === 7) return null;
  return iso(isWorkDay(local, oc) && local.hour < oc.cutoffHour ? local : nextWorkDay(local, oc));
}

export function decide(o: OrderFacts, cfg: RoutingConfig, ctx: RoutingContext): Decision {
  const def = defaultOffice(o.storeCode, o.shipState, cfg);
  const c = orderContents(o.lineItems);
  const service = normService(o.shippingMethod);
  const at = (off: Office) => DateTime.fromJSDate(o.orderDate, { zone: OFFICE_TZ[off] });
  const detail: Decision["detail"] = {
    service, zip: o.shipZip, state: o.shipState, biz: o.shipBiz, weightLb: null, prices: {}, candidate: null, byStateList: false,
  };
  const bucket = (off: Office) => (off === "TEXAS" ? null : productionDay(at(off), cfg.offices[off]));
  const result = (off: Office, rule: string, reason: string, saving: number | null = null): Decision => ({
    office: off, defaultOffice: def, rule, reason, saving, prodDay: bucket(off), dtfInches: c.dtfInches, uvInches: c.uvInches, detail,
  });
  const stay = (rule: string, reason: string) => result(def, rule, reason);

  if (cfg.mode === "OFF") return stay("K0", "routing is off");
  if (cfg.stores.length && !cfg.stores.includes(o.storeCode)) return stay("K0", "store not in scope");
  if (cfg.mode === "LIVE" && cfg.liveSince && o.orderDate.getTime() < Date.parse(cfg.liveSince)) return stay("K0", "ordered before routing went live");
  // K4 comes before K1: garments are printed in Texas whatever the order type.
  if (c.tshirt) return result("TEXAS", "K4", "contains a garment: printed in Texas");
  if (o.isPickup) return stay("K1", "pickup order");
  if ((o.shipCountry && o.shipCountry !== "US") || !o.shipZip || !o.shipState) return stay("K2", "no US shipping address");
  if (c.special.length) return stay("K4b", `contains ${c.special.join(", ")}`);
  if (c.other.length) return stay("K4b", `contains other goods: ${c.other.slice(0, 2).join("; ")}`);
  if (service === "other") return stay("K2", "shipping service is not priced");
  const inches = c.dtfInches + c.uvInches;
  if (!(inches > 0)) return stay("K4b", "no print length found");

  // K7 — cheapest office.
  const weightLb = parcelWeightLb(inches, cfg);
  detail.weightLb = weightLb;
  const candidates: Office[] = ["TEXAS", ...ROUTED_OFFICES.filter((r) => cfg.offices[r].enabled || r === def)];
  for (const off of candidates) {
    detail.prices[off] = ctx.price({ office: off, service, destZip: o.shipZip, weightLb, biz: o.shipBiz, storeCode: o.storeCode });
  }
  const priceOf = (off: Office) => detail.prices[off]?.price ?? null;
  const defPrice = priceOf(def);
  const others = candidates.filter((off) => off !== def && priceOf(off) != null);
  const savingOf = (off: Office) => Math.round(((defPrice as number) - (priceOf(off) as number)) * 100) / 100;
  // Offices to try, best first, each with the saving it would bring (null = not priced).
  let ranked: Office[];
  if (defPrice != null && others.length) {
    const cheapest = others.reduce((x, y) => ((priceOf(y) as number) < (priceOf(x) as number) ? y : x));
    detail.candidate = savingOf(cheapest) > 0 ? cheapest : def;
    if (savingOf(cheapest) <= 0) return stay("K7", "default office is the cheapest");
    const worth = others.filter((off) => savingOf(off) >= cfg.minSaving);
    if (!worth.length) return stay("K7", `saving $${savingOf(cheapest).toFixed(2)} is below $${cfg.minSaving.toFixed(2)}`);
    // Cheapest first; offices within a few cents of the cheapest count as equal and the one
    // nearest to the customer wins (Detroit and Nashville share one carrier account, so
    // their prices are often identical — a Tennessee parcel must not go to Detroit for that).
    const low = Math.min(...worth.map((off) => priceOf(off) as number));
    const far = (off: Office) => zipMiles(OFFICE_ORIGIN[off], o.shipZip as string) ?? (detail.prices[off]?.zone ?? 9) * 1000;
    const level = (off: Office) => ((priceOf(off) as number) <= low + PRICE_TIE ? low : (priceOf(off) as number));
    ranked = [...worth].sort((x, y) => level(x) - level(y) || far(x) - far(y));
    detail.candidate = ranked[0];
  } else {
    // No usable prices: fall back to the state lists.
    const byState = ROUTED_OFFICES.find((r) => cfg.offices[r].enabled && cfg.offices[r].states.includes(o.shipState as string));
    detail.candidate = byState ?? def;
    detail.byStateList = true;
    if (!byState || byState === def) return stay("K7", "not priced; state list keeps the default office");
    ranked = [byState];
  }

  // Why an office cannot take this order right now (null = it can).
  const express = service !== "ground";
  const blocked = (cand: Office): [string, string] | null => {
    const local = at(cand);
    const sunday = local.weekday === 7;
    if (cand === "TEXAS") {
      // K3 for Texas: same idea, Texas has no quota or UV switch in the engine.
      return express && !sunday && local.hour >= cfg.texasExpressCutoffHour ? ["K3", "express order after the Texas cutoff"] : null;
    }
    const oc = cfg.offices[cand];
    if (oc.paused) return ["K8", `${cand} is paused`];
    if (express && !sunday) {
      if (!isWorkDay(local, oc)) return ["K8", `express order on a day ${cand} is closed`];
      if (local.hour >= oc.expressCutoffHour) return ["K3", `express order after ${cand}'s ${oc.expressCutoffHour}:00 cutoff`];
    }
    if (c.uvInches > 0 && !oc.uvOpen) return ["K5", `UV is switched off in ${cand}`];
    if (oc.maxOrderInches != null && inches > oc.maxOrderInches) return ["K6", `order is over ${oc.maxOrderInches} in`];
    // K8b: Sunday orders go to their office without touching any quota.
    const prodDay = productionDay(local, oc);
    if (prodDay) {
      const used = ctx.usage(cand, prodDay);
      if (oc.capDtf != null && c.dtfInches > 0 && used.dtf + c.dtfInches > oc.capDtf) return ["K9", `${cand} DTF quota for ${prodDay} is full`];
      if (oc.capUv != null && c.uvInches > 0 && used.uv + c.uvInches > oc.capUv) return ["K9", `${cand} UV quota for ${prodDay} is full`];
    }
    return null;
  };
  // The best office that can take it; if the best cannot, the next one that still saves enough.
  let first: [string, string] | null = null;
  for (const cand of ranked) {
    const no = blocked(cand);
    if (!no) {
      const why = detail.byStateList ? "state list (not priced)" : cand === ranked[0] ? "cheapest office" : `next cheapest office (${first?.[1]})`;
      return result(cand, "K10", why, detail.byStateList ? null : savingOf(cand));
    }
    first ??= no;
  }
  return stay(...(first as [string, string]));
}
