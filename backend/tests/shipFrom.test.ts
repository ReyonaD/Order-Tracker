// Unit tests for the ship-from writer's rules (pure functions only — no database, no network).
//   npm test
import test from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_ROUTING, RoutingConfig, normalizeRouting } from "../src/services/routing";
import { ShipOrder, SsOrder, detectWarehouses, diffPaths, effectiveMode, machineOffice, pickOrder, planWrite, unexpectedChanges, wantedOffice } from "../src/services/shipFrom";
import { ssBase } from "../src/services/ssClient";

const PROMO = 1520156, DETROIT = 2573557, NASHVILLE = 2632849, PROMO_STORE = 3525227, MC_STORE = 2684238;
const NAMES: Record<number, string> = { [PROMO]: "DTF Promo", [DETROIT]: "PRODUCTION DETROIT", [NASHVILLE]: "PRODUCTION NASHVILLE" };
const name = (id: number | null) => (id == null ? "no ship-from" : NAMES[id] ?? `location ${id}`);

/** An order the way ShipStation returns a Shopify order (shape read from the account, values made up). */
function ss(patch: Partial<SsOrder> = {}, adv: Record<string, unknown> = {}): SsOrder {
  return {
    orderId: 880011223, orderNumber: "PRO24016", orderKey: "7001112223334-7005556667778", orderDate: "2026-12-30T06:41:26.0000000",
    createDate: "2026-12-30T06:51:21.7030000", modifyDate: "2026-12-30T06:51:23.2900000", paymentDate: "2026-12-30T06:41:26.0000000", shipByDate: null,
    orderStatus: "awaiting_shipment", customerId: 1, customerUsername: "c@example.com", customerEmail: "c@example.com",
    billTo: { name: "Test Customer", company: null, street1: null, city: null, state: null, postalCode: null, country: null, phone: null, residential: null, addressVerified: null },
    shipTo: { name: "Test Customer", company: null, street1: "1 Test St", street2: null, street3: null, city: "Livonia", state: "MI", postalCode: "48150", country: "US", phone: null, residential: true, addressVerified: "Address validated successfully" },
    items: [{ orderItemId: 5551, lineItemKey: "1", sku: "GS-22", name: "DTF Gang Sheet - 22 x 60", quantity: 1, unitPrice: 30, options: [], adjustment: false, createDate: "2026-12-30T06:51:21.703", modifyDate: "2026-12-30T06:51:21.703" }],
    orderTotal: 42.5, amountPaid: 42.5, taxAmount: 2.5, shippingAmount: 10, customerNotes: null, internalNotes: null, gift: false, giftMessage: null,
    paymentMethod: "shopify_payments", requestedShippingService: "UPS® Ground", carrierCode: "ups", serviceCode: "ups_ground", packageCode: "package", confirmation: "none",
    shipDate: null, holdUntilDate: null, weight: { value: 8, units: "ounces", WeightUnits: 1 }, dimensions: null,
    insuranceOptions: { provider: null, insureShipment: false, insuredValue: 0 }, internationalOptions: { contents: null, customsItems: null, nonDelivery: null },
    advancedOptions: { warehouseId: PROMO, nonMachinable: false, saturdayDelivery: false, containsAlcohol: false, mergedOrSplit: false, mergedIds: [], parentId: null, storeId: PROMO_STORE, customField1: null, customField2: null, customField3: null, source: "web", billToParty: null, billToAccount: null, billToPostalCode: null, billToCountryCode: null, billToMyOtherAccount: 3550726, movementIndicator: null, ...adv },
    tagIds: null, userId: null, externallyFulfilled: false, externallyFulfilledBy: null, externallyFulfilledById: null, externallyFulfilledByName: null, labelMessages: null,
    ...patch,
  } as SsOrder;
}

test("ship-from: the write is the order as read with one field changed", () => {
  const before = ss();
  const frozen = JSON.stringify(before);
  const p = planWrite(before, DETROIT, name);
  assert.equal(p.action, "write");
  if (p.action !== "write") return;
  assert.equal(p.from, PROMO);
  assert.deepEqual(diffPaths(before, p.body), ["advancedOptions.warehouseId"]);
  assert.equal(p.body.advancedOptions?.warehouseId, DETROIT);
  assert.equal(p.body.orderKey, before.orderKey); // the key ShipStation finds the order by
  assert.equal(p.body.orderId, before.orderId);
  assert.equal((p.body.items as { orderItemId: number }[])[0].orderItemId, 5551); // items keep their ids: no duplicates
  assert.equal(JSON.stringify(before), frozen, "the order that was read is not modified");
});

test("ship-from: nothing is written when the location is already right", () => {
  const p = planWrite(ss({}, { warehouseId: DETROIT }), DETROIT, name);
  assert.deepEqual(p, { action: "none", state: "OK", note: "already PRODUCTION DETROIT" });
});

test("ship-from: a bought label is never touched", () => {
  const wrong = planWrite(ss({ orderStatus: "shipped" }), DETROIT, name);
  assert.deepEqual(wrong, { action: "none", state: "LOCKED", note: "label already bought from DTF Promo, not PRODUCTION DETROIT" });
  const right = planWrite(ss({ orderStatus: "shipped" }, { warehouseId: DETROIT }), DETROIT, name);
  assert.deepEqual(right, { action: "none", state: "OK", note: "label bought from PRODUCTION DETROIT" });
});

test("ship-from: cancelled, split, externally fulfilled and unknown statuses are left alone", () => {
  assert.equal((planWrite(ss({ orderStatus: "cancelled" }), DETROIT, name) as { state: string }).state, "SKIPPED");
  assert.equal((planWrite(ss({ orderStatus: "pending_fulfillment" }), DETROIT, name) as { state: string }).state, "LOCKED");
  assert.equal((planWrite(ss({}, { mergedOrSplit: true }), DETROIT, name) as { state: string }).state, "AMBIGUOUS");
  assert.equal((planWrite(ss({ externallyFulfilled: true }), DETROIT, name) as { state: string }).state, "LOCKED");
  assert.equal((planWrite(ss({ orderKey: null }), DETROIT, name) as { state: string }).state, "AMBIGUOUS");
  assert.equal((planWrite(ss({ advancedOptions: null }), DETROIT, name) as { state: string }).state, "AMBIGUOUS");
  for (const st of ["awaiting_payment", "awaiting_shipment", "on_hold"]) assert.equal(planWrite(ss({ orderStatus: st }), DETROIT, name).action, "write", st);
});

test("ship-from: the check after a write accepts the address and the timestamps, nothing else", () => {
  const before = ss();
  const after = ss({ modifyDate: "2026-12-30T09:00:00.0000000" }, { warehouseId: DETROIT });
  (after.items as { modifyDate: string }[])[0].modifyDate = "2026-12-30T09:00:00.000";
  assert.deepEqual(unexpectedChanges(before, after), []);
  const bad = ss({ carrierCode: "fedex" }, { warehouseId: DETROIT });
  (bad.shipTo as { street1: string }).street1 = "1 TEST STREET";
  (bad.items as unknown[]).push({ orderItemId: 5552 });
  assert.deepEqual(unexpectedChanges(before, bad).sort(), ["carrierCode", "items[1]", "shipTo.street1"]);
  assert.deepEqual(unexpectedChanges(before, ss({ tagIds: [1] }, { warehouseId: DETROIT })), ["tagIds"]);
  assert.deepEqual(unexpectedChanges(before, ss({}, { warehouseId: DETROIT, customField1: "x" })), ["advancedOptions.customField1"]);
});

test("ship-from: only the exact order number in the order's own store counts", () => {
  const a = ss({ orderId: 1, orderNumber: "PRO2401" });
  const b = ss({ orderId: 2, orderNumber: "PRO24016" });
  const c = ss({ orderId: 3, orderNumber: "PRO240160" });
  const other = ss({ orderId: 4, orderNumber: "PRO24016" }, { storeId: MC_STORE });
  const one = pickOrder([a, b, c, other], "#PRO24016", [PROMO_STORE]);
  assert.equal(one.kind === "one" && one.order.orderId, 2);
  assert.deepEqual(pickOrder([a, c], "#PRO24016", [PROMO_STORE]), { kind: "none" });
  assert.deepEqual(pickOrder([other], "#PRO24016", [PROMO_STORE]), { kind: "none" });
  assert.deepEqual(pickOrder([b, ss({ orderId: 9 })], "pro24016", [PROMO_STORE]), { kind: "many", n: 2 });
  // a cancelled copy next to one open order: the open one
  const open = pickOrder([ss({ orderId: 7, orderStatus: "cancelled" }), ss({ orderId: 8 })], "PRO24016", [PROMO_STORE]);
  assert.equal(open.kind === "one" && open.order.orderId, 8);
  // a store ShipStation knows under no name we map: the number alone decides
  const loose = pickOrder([b], "PRO24016", []);
  assert.equal(loose.kind === "one" && loose.order.orderId, 2);
});

test("ship-from: a machine's office comes from its DTF Monitor warehouse", () => {
  const wh = new Map([["Detroit_DTF_1", "DETROIT"], ["Nashville_UV_1", "NASHVILLE"], ["Picasso_M_3", "PROMO"], ["HTX_2_KJ", "Houston Promo"], ["Detroit_spare", "PROMO"]]);
  assert.equal(machineOffice("Detroit_DTF_1", wh), "DETROIT");
  assert.equal(machineOffice("Nashville_UV_1", wh), "NASHVILLE");
  assert.equal(machineOffice("Picasso_M_3", wh), "TEXAS");
  assert.equal(machineOffice("HTX_2_KJ", wh), "TEXAS");
  assert.equal(machineOffice("Detroit_spare", wh), "TEXAS", "the warehouse wins over the name");
  assert.equal(machineOffice("Detroit_DTF_9", new Map()), "DETROIT", "unknown machine: the name is the fallback");
  assert.equal(machineOffice("Mystery_1", new Map()), null);
});

const cfg = (): RoutingConfig => normalizeRouting({ ...DEFAULT_ROUTING, mode: "LIVE" });
const dtf = [{ name: "DTF Gang Sheet - 22 x 60", title: "DTF Gang Sheet", quantity: 1 }];
function ord(patch: Partial<ShipOrder> = {}): ShipOrder {
  return { storeCode: "PROMO", isPickup: false, status: "NEW", displayShippingMethod: "UPS Ground", shipState: "MI", lineItems: dtf, routeOffice: "DETROIT", printCenter: null, printCenterAt: null, sheets: [], ...patch };
}
const officeOf = (m: string) => machineOffice(m, new Map([["Detroit_DTF_1", "DETROIT"], ["Nashville_DTF_2", "NASHVILLE"], ["Picasso_M_3", "PROMO"]]));
const at = (s: string) => new Date(s);

test("ship-from: the label comes from the assigned office", () => {
  assert.equal(wantedOffice(ord(), cfg(), officeOf), "DETROIT");
  assert.equal(wantedOffice(ord({ routeOffice: "NASHVILLE" }), cfg(), officeOf), "NASHVILLE");
  assert.equal(wantedOffice(ord({ routeOffice: "TEXAS" }), cfg(), officeOf), "TEXAS");
  assert.equal(wantedOffice(ord({ isPickup: true }), cfg(), officeOf), null);
  assert.equal(wantedOffice(ord({ status: "CANCELLED" }), cfg(), officeOf), null);
});

test("ship-from: a garment order is printed in Dallas whatever the office says", () => {
  const tee = [{ name: "Custom T-Shirt - Black / L", title: "Custom T-Shirt", quantity: 2 }, ...dtf];
  assert.equal(wantedOffice(ord({ lineItems: tee }), cfg(), officeOf), "TEXAS");
});

test("ship-from: the address follows the office that really printed the first sheet", () => {
  const printedInDallas = ord({ sheets: [{ machine: "Picasso_M_3", printedAt: at("2026-12-30T16:00:00Z") }, { machine: "Detroit_DTF_1", printedAt: at("2026-12-30T18:00:00Z") }] });
  assert.equal(wantedOffice(printedInDallas, cfg(), officeOf), "TEXAS");
  const printedInNashville = ord({ sheets: [{ machine: null, printedAt: null }, { machine: "Nashville_DTF_2", printedAt: at("2026-12-30T16:00:00Z") }] });
  assert.equal(wantedOffice(printedInNashville, cfg(), officeOf), "NASHVILLE");
  const unknownMachine = ord({ sheets: [{ machine: "Mystery_1", printedAt: at("2026-12-30T16:00:00Z") }] });
  assert.equal(wantedOffice(unknownMachine, cfg(), officeOf), "DETROIT", "a machine nobody knows changes nothing");
  const onlyDownloaded = ord({ sheets: [{ machine: "Picasso_M_3", printedAt: null }] });
  assert.equal(wantedOffice(onlyDownloaded, cfg(), officeOf), "DETROIT", "a download is not a print");
});

test("ship-from: a dispatcher's move decides — after a first print too", () => {
  const moved = ord({ routeOffice: "NASHVILLE", printCenter: "Nashville", printCenterAt: at("2026-12-30T17:00:00Z") });
  assert.equal(wantedOffice(moved, cfg(), officeOf), "NASHVILLE");
  const movedAfterPrint = ord({ routeOffice: "NASHVILLE", printCenter: "Nashville", printCenterAt: at("2026-12-30T17:00:00Z"), sheets: [{ machine: "Detroit_DTF_1", printedAt: at("2026-12-30T16:00:00Z") }] });
  assert.equal(wantedOffice(movedAfterPrint, cfg(), officeOf), "NASHVILLE", "moved after the first print: finished at the new center");
  const printedAfterMove = ord({ routeOffice: "NASHVILLE", printCenter: "Nashville", printCenterAt: at("2026-12-30T15:00:00Z"), sheets: [{ machine: "Detroit_DTF_1", printedAt: at("2026-12-30T16:00:00Z") }] });
  assert.equal(wantedOffice(printedAfterMove, cfg(), officeOf), "DETROIT", "printed elsewhere after the move: the printer wins");
  const toMesquite = ord({ routeOffice: "TEXAS", printCenter: "Mesquite", printCenterAt: at("2026-12-30T15:00:00Z") });
  assert.equal(wantedOffice(toMesquite, cfg(), officeOf), "TEXAS");
});

test("ship-from: locations are proposed only when the office's ZIP area has exactly one", () => {
  const w = (id: number, nm: string, zip: string) => ({ warehouseId: id, warehouseName: nm, originAddress: { postalCode: zip } });
  assert.deepEqual(detectWarehouses([w(PROMO, "DTF Promo", "75081"), w(DETROIT, "PRODUCTION DETROIT", "48150"), w(NASHVILLE, "PRODUCTION NASHVILLE", "37210-1234")]), { DETROIT, NASHVILLE });
  assert.deepEqual(detectWarehouses([w(DETROIT, "PRODUCTION DETROIT", "48150"), w(5, "Detroit 2", "48152")]), { DETROIT: null, NASHVILLE: null });
});

test("ship-from: settings — OFF unless told, ON needs the server switch", () => {
  assert.deepEqual(normalizeRouting({}).shipFrom, { mode: "OFF", warehouses: { DETROIT: null, NASHVILLE: null }, refreshMinutes: null });
  const c = normalizeRouting({ shipFrom: { mode: "ON", warehouses: { DETROIT, NASHVILLE: "x" } } });
  assert.deepEqual(c.shipFrom, { mode: "ON", warehouses: { DETROIT, NASHVILLE: null }, refreshMinutes: null });
  // asking ShipStation to fetch: off unless a number is given, never more often than every 5 minutes
  const every = (v: unknown) => normalizeRouting({ shipFrom: { refreshMinutes: v } }).shipFrom.refreshMinutes;
  assert.deepEqual([every(10), every(1), every(0), every(-3), every("10"), every(9999), every(7.4)], [10, 5, null, null, null, 240, 7]);
  assert.equal(normalizeRouting({ shipFrom: { mode: "LIVE" } }).shipFrom.mode, "OFF");
  const keep = process.env.ROUTING_ALLOW_SHIPFROM;
  delete process.env.ROUTING_ALLOW_SHIPFROM;
  assert.equal(effectiveMode(c), "DRY", "ON without the server switch only says what it would do");
  process.env.ROUTING_ALLOW_SHIPFROM = "1";
  assert.equal(effectiveMode(c), "ON");
  assert.equal(effectiveMode(normalizeRouting({ shipFrom: { mode: "DRY" } })), "DRY");
  if (keep === undefined) delete process.env.ROUTING_ALLOW_SHIPFROM; else process.env.ROUTING_ALLOW_SHIPFROM = keep;
});

test("ship-from: the ShipStation address can only be replaced by a stand-in on this machine", () => {
  const keep = process.env.SS_API_BASE;
  for (const bad of ["https://evil.example.com", "http://10.0.0.5:8102", "http://127.0.0.1.evil.com", "https://127.0.0.1:8102", "http://localhost:8102/x"]) {
    process.env.SS_API_BASE = bad;
    assert.equal(ssBase(), "https://ssapi.shipstation.com", bad);
  }
  process.env.SS_API_BASE = "http://127.0.0.1:8102/";
  assert.equal(ssBase(), "http://127.0.0.1:8102");
  if (keep === undefined) delete process.env.SS_API_BASE; else process.env.SS_API_BASE = keep;
});
