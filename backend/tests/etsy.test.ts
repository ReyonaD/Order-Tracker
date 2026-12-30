// Etsy pages: where a page's list starts, and which record a scanned order number means.
//   npm test
import test from "node:test";
import assert from "node:assert/strict";
import { listFrom, scanTarget } from "../src/routes/embroidery";

test("Etsy lists: Embroidery has no start; Custom DTF, Laser and Apparel start on Jan 1, 2027, Texas midnight", () => {
  for (const k of ["CUSTOM_DTF", "LASER", "APPAREL"] as const) delete process.env[`EMB_LIST_FROM_${k}`];
  assert.equal(listFrom("EMBROIDERY"), null);
  for (const k of ["CUSTOM_DTF", "LASER", "APPAREL"] as const) assert.equal(listFrom(k)?.toISOString(), "2027-01-01T06:00:00.000Z");
  assert.equal(listFrom("OTHER"), null);
});

test("Etsy lists: EMB_LIST_FROM_<KIND> moves the start, anything that is not a date removes it", () => {
  process.env.EMB_LIST_FROM_LASER = "2027-03-15"; // daylight time in Texas
  assert.equal(listFrom("LASER")?.toISOString(), "2027-03-15T05:00:00.000Z");
  process.env.EMB_LIST_FROM_LASER = "off";
  assert.equal(listFrom("LASER"), null);
  process.env.EMB_LIST_FROM_EMBROIDERY = "2027-01-01";
  assert.equal(listFrom("EMBROIDERY")?.toISOString(), "2027-01-01T06:00:00.000Z");
  delete process.env.EMB_LIST_FROM_LASER; delete process.env.EMB_LIST_FROM_EMBROIDERY;
});

const rec = (id: string, day: string, printStatus: string | null, ssStatus = "shipped") => ({ id, orderDate: new Date(day), printStatus, ssStatus });
test("Etsy scan: an order number ShipStation has twice means the record that still has to be produced", () => {
  // the first product was printed, the re-send is not
  assert.equal(scanTarget([rec("first", "2026-12-01", "PRINTED"), rec("resend", "2026-12-20", null)]).id, "resend");
  assert.equal(scanTarget([rec("resend", "2026-12-20", null), rec("first", "2026-12-01", "PRINTED")]).id, "resend");
  // neither printed: the newest first, the older one on the next scan
  assert.equal(scanTarget([rec("first", "2026-12-01", null), rec("resend", "2026-12-20", null)]).id, "resend");
  // both printed: answered "already" for the newest
  assert.equal(scanTarget([rec("first", "2026-12-01", "PRINTED"), rec("resend", "2026-12-20", "PRINTED")]).id, "resend");
  // a cancelled re-send is not what the operator holds in the hand
  assert.equal(scanTarget([rec("first", "2026-12-01", null), rec("resend", "2026-12-20", null, "cancelled")]).id, "first");
  assert.equal(scanTarget([rec("first", "2026-12-01", null), rec("resend", "2026-12-20", "CANCELED")]).id, "first");
  // one record: that one, whatever its state
  assert.equal(scanTarget([rec("only", "2026-12-01", "CANCELED")]).id, "only");
});
