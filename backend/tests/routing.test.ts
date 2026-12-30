// Unit tests for the routing engine (pure functions only — no database, no network).
//   npm test
import test from "node:test";
import assert from "node:assert/strict";
import { DateTime } from "luxon";
import { normService } from "../src/services/labelPrices";
import { LabelRow, PriceTable, weightTier } from "../src/services/priceTable";
import { DEFAULT_ROUTING, OrderFacts, RoutingConfig, RoutingContext, decide, normalizeRouting, orderContents, parcelWeightLb, productionDay } from "../src/services/routing";
import { cleanZip, zoneOf } from "../src/services/zones";

const GROUND = "UPS® Ground - (Same Day Shipping) (2-5 Day Delivery) (Free for $149+)";
const NEXT_DAY = "UPS® Overnight Shipping (Same-Day Ship Out) (Next Day Delivery)";
const dtf = (len = 60, qty = 1) => ({ name: `DTF Gang Sheet - 22 x ${len}`, title: "DTF Gang Sheet", quantity: qty });
const uv = (len = 24) => ({ name: `UV DTF Gang Sheet - 22 x ${len}`, title: "UV DTF Gang Sheet", quantity: 1 });
/** A wall-clock time in Dallas (America/Chicago). 2026-12-16 is a Wednesday. */
const dallas = (s: string) => DateTime.fromISO(s, { zone: "America/Chicago" }).toJSDate();

function cfg(patch: Partial<RoutingConfig> = {}, detroit = {}, nashville = {}): RoutingConfig {
  const c = normalizeRouting({ ...DEFAULT_ROUTING, mode: "SHADOW", ...patch });
  Object.assign(c.offices.DETROIT, detroit);
  Object.assign(c.offices.NASHVILLE, nashville);
  return c;
}
function order(patch: Partial<OrderFacts> = {}): OrderFacts {
  return {
    storeCode: "PROMO", isPickup: false, orderDate: dallas("2026-12-16T10:00"), shippingMethod: GROUND,
    shipState: "MI", shipZip: "48150", shipCountry: "US", shipBiz: false, lineItems: [dtf()], ...patch,
  };
}
type Prices = Partial<Record<"TEXAS" | "DETROIT" | "NASHVILLE", number | null>>;
function ctx(prices: Prices = { TEXAS: 9.28, DETROIT: 7.85, NASHVILLE: 8.42 }, used: Record<string, { dtf: number; uv: number }> = {}): RoutingContext {
  return {
    price: (q) => {
      const p = prices[q.office];
      return p == null ? null : { price: p, n: 9, zipExtra: 0, level: "cell14", zone: 5, tier: 1 };
    },
    usage: (office, day) => used[`${office}|${day}`] ?? { dtf: 0, uv: 0 },
  };
}

const DET_ONLY: Prices = { TEXAS: 9.28, DETROIT: 7.85 }; // Nashville has no price for the order

test("K0: routing off or store out of scope keeps the default office", () => {
  assert.equal(decide(order(), cfg({ mode: "OFF" }), ctx()).rule, "K0");
  const d = decide(order(), cfg({ stores: ["PICASSO"] }), ctx());
  assert.deepEqual([d.rule, d.office], ["K0", "TEXAS"]);
});

test("K1: pickup orders are never routed", () => {
  const d = decide(order({ isPickup: true, shippingMethod: "Pick-up" }), cfg(), ctx());
  assert.deepEqual([d.rule, d.office], ["K1", "TEXAS"]);
});

test("K4: garments go to Texas, also for a Detroit-home store, also for pickups, also when pink", () => {
  const tee = { name: "Custom T-Shirt | Indiana DTF - Black / L", title: "Custom T-Shirt", quantity: 2 };
  const d = decide(order({ storeCode: "INDIANA", lineItems: [dtf(), tee] }), cfg(), ctx());
  assert.deepEqual([d.rule, d.office, d.defaultOffice], ["K4", "TEXAS", "DETROIT"]);
  assert.equal(decide(order({ isPickup: true, lineItems: [tee] }), cfg(), ctx()).rule, "K4");
  const pink = { name: "Gildan 5000 Heavy Cotton Tee - Light Pink / M", title: "Gildan 5000 Heavy Cotton Tee", quantity: 1 };
  assert.equal(orderContents([pink]).tshirt, true);
});

test("K2: no US address, or a service we do not price", () => {
  assert.equal(decide(order({ shipZip: null }), cfg(), ctx()).rule, "K2");
  assert.equal(decide(order({ shipCountry: "CA" }), cfg(), ctx()).rule, "K2");
  assert.equal(decide(order({ shippingMethod: "UPS® Ground Saver - (Same-Day Shipping)" }), cfg(), ctx()).rule, "K2");
});

test("K4b: sublimation, samples and unknown goods stay; tips and fees are not goods", () => {
  const sub = { name: "Sublimation Print 22 x 30", title: "Sublimation Print", quantity: 1 };
  assert.equal(decide(order({ lineItems: [dtf(), sub] }), cfg(), ctx()).rule, "K4b");
  const ink = { name: "DTF White Ink 1L", title: "DTF White Ink", quantity: 1 };
  assert.equal(decide(order({ lineItems: [dtf(), ink] }), cfg(), ctx()).rule, "K4b");
  const extras = [{ title: "Tip", name: "Tip", quantity: 1 }, { title: "Fee for Fast Print (in 1-3 Hours)", name: "Fee for Fast Print (in 1-3 Hours)", quantity: 1 }];
  assert.equal(decide(order({ lineItems: [dtf(), ...extras] }), cfg(), ctx()).office, "DETROIT");
});

test("K7: cheapest office wins when it saves at least the threshold", () => {
  const d = decide(order(), cfg(), ctx());
  assert.deepEqual([d.office, d.rule, d.saving], ["DETROIT", "K10", 1.43]);
  assert.equal(d.prodDay, "2026-12-16");
  // 30 cents is not worth moving the order
  const small = decide(order(), cfg(), ctx({ TEXAS: 8.15, DETROIT: 7.85, NASHVILLE: 8.42 }));
  assert.deepEqual([small.office, small.rule, small.detail.candidate], ["TEXAS", "K7", "DETROIT"]);
  // exactly the threshold is enough
  assert.equal(decide(order(), cfg(), ctx({ TEXAS: 8.35, DETROIT: 7.85 })).office, "DETROIT");
  // the default is already the cheapest
  const home = decide(order({ shipState: "TX", shipZip: "75081" }), cfg(), ctx({ TEXAS: 8.05, DETROIT: 9.28, NASHVILLE: 8.42 }));
  assert.deepEqual([home.office, home.rule], ["TEXAS", "K7"]);
});

test("K7: a Detroit-home store's order can move to Texas or Nashville", () => {
  const d = decide(order({ storeCode: "INDIANA", shipState: "TX", shipZip: "75081" }), cfg(), ctx({ TEXAS: 8.05, DETROIT: 9.28, NASHVILLE: 8.82 }));
  assert.deepEqual([d.office, d.defaultOffice, d.saving, d.prodDay], ["TEXAS", "DETROIT", 1.23, null]);
});

test("K7: a custom threshold is respected", () => {
  assert.equal(decide(order(), cfg({ minSaving: 2 }), ctx()).office, "TEXAS");
});

test("K7 fallback: without prices the state list decides", () => {
  const d = decide(order(), cfg(), ctx({}));
  assert.deepEqual([d.office, d.rule, d.saving, d.detail.byStateList], ["DETROIT", "K10", null, true]);
  assert.equal(decide(order({ shipState: "TX", shipZip: "75081" }), cfg(), ctx({})).office, "TEXAS");
  // default office priced but nothing to compare with → still the state list
  assert.equal(decide(order({ shipState: "TN", shipZip: "37210" }), cfg(), ctx({ TEXAS: 8.8 })).office, "NASHVILLE");
});

test("K3: express orders are routed only before the office's 16:00, in the office's own time", () => {
  // 15:30 in Dallas is 16:30 in Detroit → too late for Detroit
  const late = decide(order({ shippingMethod: NEXT_DAY, orderDate: dallas("2026-12-16T15:30") }), cfg(), ctx({ TEXAS: 48, DETROIT: 27 }));
  assert.deepEqual([late.office, late.rule], ["TEXAS", "K3"]);
  // 14:30 in Dallas is 15:30 in Detroit → goes
  assert.equal(decide(order({ shippingMethod: NEXT_DAY, orderDate: dallas("2026-12-16T14:30") }), cfg(), ctx({ TEXAS: 48, DETROIT: 27 })).office, "DETROIT");
  // Nashville is on Dallas time
  const tn = { shippingMethod: NEXT_DAY, shipState: "TN", shipZip: "37210" };
  assert.equal(decide(order({ ...tn, orderDate: dallas("2026-12-16T15:59") }), cfg(), ctx({ TEXAS: 48, NASHVILLE: 27 })).office, "NASHVILLE");
  assert.equal(decide(order({ ...tn, orderDate: dallas("2026-12-16T16:00") }), cfg(), ctx({ TEXAS: 48, NASHVILLE: 27 })).rule, "K3");
  // Ground is not bound by the express cutoff: it counts for the next working day instead
  const ground = decide(order({ orderDate: dallas("2026-12-16T18:00") }), cfg(), ctx());
  assert.deepEqual([ground.office, ground.prodDay], ["DETROIT", "2026-12-17"]);
});

test("K3 for Texas: an express order of a Detroit-home store moves to Texas only before the Texas cutoff", () => {
  const o = { storeCode: "INDIANA", shippingMethod: NEXT_DAY, shipState: "TX", shipZip: "75081" };
  assert.equal(decide(order({ ...o, orderDate: dallas("2026-12-16T15:00") }), cfg(), ctx({ TEXAS: 25, DETROIT: 50 })).office, "TEXAS");
  assert.deepEqual(
    (({ office, rule }) => [office, rule])(decide(order({ ...o, orderDate: dallas("2026-12-16T16:30") }), cfg(), ctx({ TEXAS: 25, DETROIT: 50 }))),
    ["DETROIT", "K3"]
  );
});

test("K8b: Sunday orders are routed as usual, with no cutoff and no quota", () => {
  const sunday = dallas("2026-12-20T19:00");
  const d = decide(order({ shippingMethod: NEXT_DAY, orderDate: sunday }), cfg({}, { capDtf: 10 }), ctx({ TEXAS: 48, DETROIT: 27 }));
  assert.deepEqual([d.office, d.rule, d.prodDay], ["DETROIT", "K10", null]);
});

test("K8: a paused office gets nothing; an express order on a closed day stays", () => {
  assert.deepEqual((({ office, rule }) => [office, rule])(decide(order(), cfg({}, { paused: true }), ctx(DET_ONLY))), ["TEXAS", "K8"]);
  const holiday = decide(order({ shippingMethod: NEXT_DAY }), cfg({}, { holidays: ["2026-12-16"] }), ctx({ TEXAS: 48, DETROIT: 27 }));
  assert.deepEqual([holiday.office, holiday.rule], ["TEXAS", "K8"]);
  // Ground on a holiday is printed the next working day
  assert.equal(decide(order(), cfg({}, { holidays: ["2026-12-16"] }), ctx()).prodDay, "2026-12-17");
});

test("a disabled office is never a candidate", () => {
  const d = decide(order(), cfg({}, { enabled: false }), ctx());
  assert.equal(d.office, "NASHVILLE"); // next cheapest that still saves ≥ $0.50
  assert.equal(decide(order(), cfg({}, { enabled: false }, { enabled: false }), ctx()).office, "TEXAS");
});

test("K5: UV orders stay when the office's UV is switched off; DTF still goes", () => {
  assert.equal(decide(order({ lineItems: [dtf(), uv()] }), cfg({}, { uvOpen: false }), ctx(DET_ONLY)).rule, "K5");
  assert.equal(decide(order(), cfg({}, { uvOpen: false }), ctx()).office, "DETROIT");
});

test("K6: optional per-order inch limit", () => {
  assert.equal(decide(order({ lineItems: [dtf(120, 10)] }), cfg({}, { maxOrderInches: 1000 }), ctx(DET_ONLY)).rule, "K6");
  assert.equal(decide(order({ lineItems: [dtf(100, 10)] }), cfg({}, { maxOrderInches: 1000 }), ctx()).office, "DETROIT");
});

test("K9: the daily inch quota, DTF and UV counted apart", () => {
  const used = { "DETROIT|2026-12-16": { dtf: 900, uv: 0 } };
  assert.equal(decide(order({ lineItems: [dtf(100)] }), cfg({}, { capDtf: 1000 }), ctx(undefined, used)).office, "DETROIT"); // fits exactly
  const full = decide(order({ lineItems: [dtf(101)] }), cfg({}, { capDtf: 1000 }), ctx(DET_ONLY, used));
  assert.deepEqual([full.office, full.rule], ["TEXAS", "K9"]);
  // UV has its own ceiling
  assert.equal(decide(order({ lineItems: [uv(24)] }), cfg({}, { capDtf: 1000, capUv: 20 }), ctx(DET_ONLY, used)).rule, "K9");
  assert.equal(decide(order({ lineItems: [uv(24)] }), cfg({}, { capDtf: 900, capUv: 100 }), ctx(undefined, used)).office, "DETROIT");
  // after the cutoff the order is counted against tomorrow's quota
  const tomorrow = { "DETROIT|2026-12-17": { dtf: 1000, uv: 0 } };
  assert.equal(decide(order({ orderDate: dallas("2026-12-16T18:00") }), cfg({}, { capDtf: 1000 }), ctx(DET_ONLY, tomorrow)).rule, "K9");
});

test("equal prices: the office nearest to the customer wins", () => {
  const tn = { shipState: "TN", shipZip: "37745" };
  // Detroit and Nashville share one carrier account, so the same price is common
  assert.equal(decide(order(tn), cfg(), ctx({ TEXAS: 9.1, DETROIT: 7.87, NASHVILLE: 7.87 })).office, "NASHVILLE");
  // two cents are not a reason to send a Florida parcel to Detroit
  const fl = { shipState: "FL", shipZip: "32713" };
  const near = decide(order(fl), cfg(), ctx({ TEXAS: 9.1, DETROIT: 8.4, NASHVILLE: 8.42 }));
  assert.deepEqual([near.office, near.saving, near.reason], ["NASHVILLE", 0.68, "cheapest office"]);
  // a real difference still wins over distance
  assert.equal(decide(order(fl), cfg(), ctx({ TEXAS: 9.1, DETROIT: 7.85, NASHVILLE: 8.42 })).office, "DETROIT");
  // the nearer office must itself save enough
  assert.equal(decide(order(fl), cfg(), ctx({ TEXAS: 8.95, DETROIT: 8.4, NASHVILLE: 8.48 })).office, "DETROIT");
});

test("the cheapest office cannot take it: the next one that still saves enough gets it", () => {
  const paused = decide(order(), cfg({}, { paused: true }), ctx());
  assert.deepEqual([paused.office, paused.rule, paused.saving, paused.reason], ["NASHVILLE", "K10", 0.86, "next cheapest office (DETROIT is paused)"]);
  const used = { "DETROIT|2026-12-16": { dtf: 1000, uv: 0 } };
  const full = decide(order(), cfg({}, { capDtf: 1000 }), ctx(undefined, used));
  assert.deepEqual([full.office, full.prodDay], ["NASHVILLE", "2026-12-16"]);
  // Detroit closes for express an hour before Nashville (Eastern time)
  const late = decide(order({ shippingMethod: NEXT_DAY, orderDate: dallas("2026-12-16T15:30") }), cfg(), ctx({ TEXAS: 48, DETROIT: 27, NASHVILLE: 33 }));
  assert.deepEqual([late.office, late.saving], ["NASHVILLE", 15]);
  // the next office saves too little → the order stays, with the first office's reason
  const stays = decide(order(), cfg({}, { paused: true }), ctx({ TEXAS: 9.28, DETROIT: 7.85, NASHVILLE: 9.0 }));
  assert.deepEqual([stays.office, stays.rule, stays.reason], ["TEXAS", "K8", "DETROIT is paused"]);
  // both blocked
  assert.equal(decide(order(), cfg({}, { paused: true }, { paused: true }), ctx()).office, "TEXAS");
});

test("an order staying at its Detroit home office is counted in Detroit's day", () => {
  const d = decide(order({ storeCode: "INDIANA", shipState: "IN", shipZip: "46220" }), cfg(), ctx({ TEXAS: 8.82, DETROIT: 7.85, NASHVILLE: 7.85 }));
  assert.deepEqual([d.office, d.rule, d.prodDay, d.dtfInches], ["DETROIT", "K7", "2026-12-16", 60]);
});

test("productionDay", () => {
  const oc = DEFAULT_ROUTING.offices.DETROIT;
  const at = (s: string) => DateTime.fromISO(s, { zone: "America/Detroit" });
  assert.equal(productionDay(at("2026-12-18T15:00"), oc), "2026-12-18"); // Friday before the cutoff
  assert.equal(productionDay(at("2026-12-18T16:00"), oc), "2026-12-19"); // Friday after → Saturday (a working day)
  assert.equal(productionDay(at("2026-12-19T17:00"), oc), "2026-12-21"); // Saturday after → Monday
  assert.equal(productionDay(at("2026-12-20T10:00"), oc), null); // Sunday: no quota bucket
  assert.equal(productionDay(at("2026-12-19T17:00"), { ...oc, holidays: ["2026-12-21"] }), "2026-12-22");
});

test("orderContents: inches by type", () => {
  const c = orderContents([dtf(60, 2), uv(24), { name: "Color Chart", title: "Color Chart", quantity: 1 }]);
  assert.deepEqual([c.dtfInches, c.uvInches, c.special, c.other, c.tshirt], [120, 24, ["Color Chart"], [], false]);
});

test("normService: checkout titles, ShipStation codes and Shopify label names", () => {
  const cases: [string, string][] = [
    [GROUND, "ground"], ["UPS® Ground - (Next-Day Ship Out) (2-5 Day Delivery)", "ground"], ["Standard", "ground"],
    ["ups ups_ground", "ground"], ["UPS UPS® Ground", "ground"],
    [NEXT_DAY, "nextday"], ["UPS® Next Day Air Shipping (Same-Day Ship Out)", "nextday"], ["ups ups_next_day_air", "nextday"],
    ["UPS® Second Day Air Shipping (Same-Day Ship Out) (2 Day Delivery)", "2day"], ["ups ups_2nd_day_air", "2day"], ["UPS 2nd Day Air®", "2day"],
    ["UPS® Ground Saver", "other"], ["UPS SurePost® (USPS) < 1lb", "other"], ["UPS® Overnight Saturday Delivery", "other"],
    ["UPS Next Day Air Saver®", "other"], ["fedex fedex_2day", "other"], ["ups ups_next_day_air_early_am", "other"],
    ["Picasso Print DTF- Main Office Dallas", "other"], ["", "other"],
  ];
  for (const [raw, want] of cases) assert.equal(normService(raw), want, raw);
});

test("zones: distance bands between ZIP prefixes", () => {
  assert.equal(cleanZip("48150-1234"), "48150");
  assert.equal(cleanZip("K1A 0B1"), null);
  assert.equal(zoneOf("48150", "48201"), 2); // Livonia → Detroit
  assert.equal(zoneOf("75081", "48150"), 5); // Dallas → Detroit, ~1000 mi
  assert.equal(zoneOf("75081", "98101"), 7); // Dallas → Seattle
  assert.equal(zoneOf("48150", "98101"), 8);
  assert.equal(zoneOf("75081", "99501"), null); // Alaska is not priced
  assert.equal(zoneOf("75081", "00000"), null);
});

test("price table: recent labels first, then 60 days, address type, neighbouring weight, ZIP surcharge", () => {
  const now = Date.UTC(2026, 11, 20);
  const day = 86_400_000;
  const row = (p: Partial<LabelRow>): LabelRow => ({ channel: "shipstation", service: "ground", zone: 2, tier: 1, biz: false, zip: "48201", cost: 7.85, t: now - day, ...p });
  const many = (n: number, p: Partial<LabelRow>) => Array.from({ length: n }, () => row(p));
  const q = { office: "DETROIT" as const, service: "ground" as const, destZip: "48201", weightLb: 0.4, biz: false };

  assert.equal(new PriceTable([]).estimate(q, now), null);
  assert.equal(new PriceTable(many(5, {})).estimate(q, now), null); // five labels are not a price yet
  assert.equal(new PriceTable(many(6, {})).estimate(q, now)?.level, "cell60"); // too few for the 14- and 30-day windows
  const recent = new PriceTable([...many(12, { cost: 8.1 }), ...many(40, { cost: 7.85, t: now - 30 * day })]).estimate(q, now);
  assert.deepEqual([recent?.price, recent?.level], [8.1, "cell14"]); // a busy cell follows the new price at once
  const thin = new PriceTable([...many(3, { cost: 11.3 }), ...many(9, { cost: 7.85, t: now - 20 * day })]).estimate(q, now);
  assert.deepEqual([thin?.price, thin?.level], [7.85, "cell30"]); // three surcharged labels do not move a thin cell
  assert.equal(new PriceTable(many(12, { t: now + day })).estimate(q, now), null); // labels after asOf do not exist yet
  // business addresses have their own cell when there are enough of them
  const mixed = new PriceTable([...many(12, { cost: 8.05 }), ...many(12, { biz: true, cost: 6.02 })]);
  assert.equal(mixed.estimate({ ...q, biz: true }, now)?.price, 6.02);
  assert.equal(mixed.estimate({ ...q, biz: null }, now)?.level, "anyAddr14");
  // 2 lb parcel, only 1 lb labels in the zone
  assert.equal(new PriceTable(many(12, {})).estimate({ ...q, weightLb: 1.4 }, now)?.level, "nearWeight");
  assert.equal(weightTier(5.2), 7);
  // a ZIP whose labels always run $3.45 above the cell
  const das = new PriceTable([...many(20, {}), ...many(3, { zip: "48111", cost: 11.3 })]).estimate({ ...q, destZip: "48111" }, now);
  assert.deepEqual([das?.price, das?.zipExtra], [11.3, 3.45]);
  // Texas labels live in their own channel
  assert.equal(new PriceTable(many(12, {})).estimate({ ...q, office: "TEXAS" }, now), null);
  // a heavy parcel with no cell of its own: the line through the zone's lighter labels
  const line = new PriceTable([...many(4, { tier: 1, cost: 30 }), ...many(4, { tier: 2, cost: 33 }), ...many(4, { tier: 4, cost: 39 }), row({ tier: 4, cost: 80 })]);
  const heavy = line.estimate({ ...q, weightLb: 6.5 }, now);
  assert.deepEqual([heavy?.price, heavy?.level, heavy?.tier], [48, "zoneFit", 7]);
  assert.equal(line.estimate({ ...q, weightLb: 40 }, now), null); // too far beyond what was ever shipped
});

test("parcel weight from print length", () => {
  assert.equal(parcelWeightLb(100, DEFAULT_ROUTING), 0.46);
  assert.equal(parcelWeightLb(1500, DEFAULT_ROUTING), 5.92);
  assert.equal(parcelWeightLb(10, DEFAULT_ROUTING), 0.2); // never lighter than the envelope
  const d = decide(order({ lineItems: [dtf(60, 10)] }), cfg(), ctx());
  assert.equal(d.detail.weightLb, 2.41);
});

test("settings: bad values fall back, a missing ceiling means no ceiling", () => {
  const c = normalizeRouting({
    mode: "SHADOW", minSaving: -1, texasExpressCutoffHour: 99, weight: { baseLb: 0, lbPerInch: 0.004 }, stores: [" promo ", ""],
    offices: { DETROIT: { capDtf: "5000", capUv: 800, workDays: [1, 2, 9, "x"], holidays: ["2026-12-25", "xmas"], states: ["mi", "Ohio", " oh "], cutoffHour: 15.7, paused: "yes" } },
  });
  assert.equal(c.mode, "SHADOW");
  assert.deepEqual([c.minSaving, c.texasExpressCutoffHour, c.weight.baseLb, c.weight.lbPerInch], [0.5, 16, 0.07, 0.004]);
  assert.deepEqual(c.stores, ["PROMO"]);
  const d = c.offices.DETROIT;
  assert.deepEqual([d.capDtf, d.capUv, d.maxOrderInches], [null, 800, null]);
  assert.deepEqual([d.workDays, d.holidays, d.states], [[1, 2], ["2026-12-25"], ["MI", "OH"]]);
  assert.deepEqual([d.cutoffHour, d.paused, d.enabled], [15, false, true]);
  assert.deepEqual(c.offices.NASHVILLE, normalizeRouting(null).offices.NASHVILLE); // untouched office keeps its defaults
  assert.equal(normalizeRouting({ mode: "nonsense" }).mode, "OFF");
});

// ── Folder rules (plan §3.2) ─────────────────────────────────────────────────
import { centerGroup, fileType, orderPlacement, targetFolder } from "../src/services/routeFolder";

test("folders: pickups follow the pickup-point table, shipping follows the engine", () => {
  const pick = (storeCode: string, displayShippingMethod: string, tshirt = false) => orderPlacement({ storeCode, isPickup: true, displayShippingMethod, tshirt, office: null });
  assert.deepEqual([pick("MISSOURI", "Pick-up").office, pick("INDIANA", "Pick-up").office, pick("PICASSO", "Detroit Pick-up").office, pick("PICASSO", "Pick-up").office], ["Mesquite", "Dallas", "Detroit", "Dallas"]);
  assert.deepEqual([pick("PROMO", "Houston Pickup").office, pick("MUSICCITY", "Pick-up").office, pick("CHEETAH", "Pick-up").office], ["Houston", "Nashville", "Cheetah"]);
  assert.equal(pick("WESTCOAST", "Pick-up").office, null); // unknown pickup point: never guessed
  const ship = (storeCode: string, office: "TEXAS" | "DETROIT" | "NASHVILLE" | null, tshirt = false) => orderPlacement({ storeCode, isPickup: false, displayShippingMethod: "UPS Ground", tshirt, office });
  assert.deepEqual([ship("PROMO", "TEXAS").office, ship("CHEETAH", "TEXAS").office, ship("PROMO", "DETROIT").office, ship("CHEETAH", "NASHVILLE").office], ["Dallas", "Cheetah", "Detroit", "Nashville"]);
  assert.equal(ship("PROMO", null).office, null);
  // garments: Dallas, except the Cheetah store and Promo Mesquite pickup
  assert.deepEqual([ship("INDIANA", "DETROIT", true).office, ship("CHEETAH", "TEXAS", true).office, pick("PROMO", "Mesquite Pickup", true).office, pick("PROMO", "Houston Pickup", true).office, pick("MISSOURI", "Pick-up", true).office], ["Dallas", "Cheetah", "Mesquite", "Dallas", "Dallas"]);
});

test("folders: glitter, glow and UV are read from the start of the file name", () => {
  assert.equal(fileType("UV - PRO23913 (1-2) -60INCH (1x) - Jane.png"), "UV");
  assert.equal(fileType("++31-- GLITTER - P29402 (1-1) -24INCH (2x).png"), "GLITTER");
  assert.equal(fileType("GLOW IN THE DARK - G8843 (1-1) -12INCH (1x).png"), "GLOW");
  assert.equal(fileType("REPRINT UV - B7863 (1-1) -24INCH (1x).png"), "UV");
  assert.equal(fileType("PRO23901 (1-1) -60INCH (1x) - WITH GLITTER ORDER TOGETHER.png"), null);
  assert.equal(fileType("PRO23901 (2-5) -120INCH (1x) - Guven.png"), null);
  const o = { storeCode: "PROMO", isPickup: false, displayShippingMethod: "UPS Ground", tshirt: false, office: "DETROIT" as const };
  assert.equal(targetFolder(o, "PRO1 (1-1) -60INCH (1x).png").path, "Detroit/SHIPPING");
  assert.equal(targetFolder(o, "UV - PRO1 (1-1) -24INCH (1x).png").path, "Detroit/UV");
  assert.equal(targetFolder({ ...o, isPickup: true, displayShippingMethod: "Plano Pickup", office: null }, "GLITTER - PRO1 (1-1) -24INCH (1x).png").path, "Dallas/GLITTER");
});

test("LIVE: orders placed before routing went live keep their home office", () => {
  const live = cfg({ mode: "LIVE", liveSince: "2026-12-16T12:00:00-06:00" });
  const before = decide(order({ orderDate: dallas("2026-12-16T11:59") }), live, ctx());
  assert.deepEqual([before.rule, before.office, before.reason], ["K0", "TEXAS", "ordered before routing went live"]);
  assert.equal(decide(order({ orderDate: dallas("2026-12-16T12:01") }), live, ctx()).office, "DETROIT");
  // shadow mode has no such line: it only observes
  assert.equal(decide(order({ orderDate: dallas("2026-12-16T11:59") }), cfg({ liveSince: "2026-12-16T12:00:00-06:00" }), ctx()).office, "DETROIT");
});

test("settings: file distribution is off unless switched on; a bad live-since date is dropped", () => {
  assert.equal(normalizeRouting({}).distributor, false);
  assert.equal(normalizeRouting({ distributor: "yes" }).distributor, false);
  assert.equal(normalizeRouting({ distributor: true }).distributor, true);
  assert.equal(normalizeRouting({ liveSince: "soon" }).liveSince, null);
  assert.equal(normalizeRouting({ liveSince: "2026-12-29T10:00:00.000Z" }).liveSince, "2026-12-29T10:00:00.000Z");
});

test("folders: real-life names with notes, priority marks and reprints", () => {
  const type = (n: string) => fileType(n);
  assert.equal(type("++1PX - HAS UV - PRO1234 (1x) (1-3) Test-300INCH.png"), null);
  assert.equal(type("1PX - WITH UV - PRO1234 (1x) - (1) Test-120INCH.png"), null);
  assert.equal(type("+++UV - PRO1234 (1X) - (1) Test-150INCH.png"), "UV");
  assert.equal(type("REPRINT - UV - PRO1234 (1X) - (1) Test-150INCH.png"), "UV");
  assert.equal(type("GLOW IN THE DARK - 1PX - PRO1234 (1x) - (1) Test-60INCH.png"), "GLOW");
  assert.equal(type("++GLITTER - 1PX - PRO1234 (2x) - (1) Test-60INCH.png"), "GLITTER");
});

test("folders: the dispatcher's print center wins over every rule; the type folder still comes from the file", () => {
  const ship = { storeCode: "PROMO", isPickup: false, displayShippingMethod: "UPS Ground", tshirt: false, office: "DETROIT" as const };
  assert.equal(targetFolder({ ...ship, center: "Mesquite" }, "PRO1 (1-2) -60INCH (1x).png").path, "Mesquite/SHIPPING");
  assert.equal(targetFolder({ ...ship, center: "Mesquite" }, "UV - PRO1 (2-2) -24INCH (1x).png").path, "Mesquite/UV");
  // a pickup keeps its PICKUP folder, only the print center changes
  const pick = { storeCode: "MISSOURI", isPickup: true, displayShippingMethod: "Pick-up", tshirt: false, office: null };
  assert.equal(targetFolder(pick, "MS1 (1-1) -60INCH (1x).png").path, "Mesquite/PICKUP");
  assert.equal(targetFolder({ ...pick, center: "Detroit" }, "MS1 (1-1) -60INCH (1x).png").path, "Detroit/PICKUP");
  assert.equal(targetFolder({ ...pick, center: "Detroit" }, "GLOW - MS1 (1-1) -60INCH (1x).png").path, "Detroit/GLOW");
  // a garment order too: the dispatcher decides
  assert.equal(orderPlacement({ ...ship, tshirt: true, center: "Nashville" }).office, "Nashville");
  assert.equal(orderPlacement({ ...ship, tshirt: true, center: null }).office, "Dallas");
  assert.deepEqual(["Cheetah", "Dallas", "Houston", "Mesquite", "Detroit", "Nashville"].map((c) => centerGroup(c as "Dallas")), ["TEXAS", "TEXAS", "TEXAS", "TEXAS", "DETROIT", "NASHVILLE"]);
});
