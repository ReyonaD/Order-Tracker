// Admin › Routing: settings, the shadow report and the price-table feed (admin only).
import { Router } from "express";
import { DateTime } from "luxon";
import { prisma } from "../db";
import { requireAuth, requireRole } from "../middleware/auth";
import { priceTable } from "../services/priceTable";
import { getSyncState, syncLabels } from "../services/routingJobs";
import { buildReport } from "../services/routingReport";
import { env } from "../env";
import type { Office } from "../services/labelPrices";
import { RoutingConfig, defaultOffice } from "../services/routing";
import { getRoutingConfig, saveRoutingConfig, saveShipFromSettings, setOfficeManually } from "../services/routingStore";
import { clearShipFromHalt, detectWarehouses, effectiveMode, getRefreshState, getShipFromState, refreshStores, resetShipFromCache, shipFromOverview, shipFromWriteAllowed, ssAccount, syncShipFrom } from "../services/shipFrom";
import { ssConfigured, ssIsStandIn } from "../services/ssClient";

export const routingRouter = Router();
routingRouter.use(requireAuth, requireRole("ADMIN"));

routingRouter.get("/config", async (_req, res) => {
  res.json({ status: "success", config: await getRoutingConfig(0), liveAllowed: liveAllowed() });
});

// LIVE mode and the file distributor change where work goes. Both are refused unless this
// server was started with ROUTING_ALLOW_LIVE=1 — production is not, until the stage that
// needs them is approved (plan §4); the rehearsal on the office PC is.
export const liveAllowed = () => process.env.ROUTING_ALLOW_LIVE === "1";
routingRouter.put("/config", async (req, res) => {
  const cur = await getRoutingConfig(0);
  const b = (req.body && typeof req.body === "object" ? req.body : {}) as Partial<RoutingConfig>;
  if (!liveAllowed() && (b.mode === "LIVE" || b.distributor === true)) {
    res.status(400).json({ status: "error", message: "LIVE mode and file distribution are not switched on for this server yet — only OFF and SHADOW" });
    return;
  }
  // Laid over the stored settings, so saving one field never resets the others. Orders placed
  // before LIVE was switched on keep their home office (their files may already be somewhere).
  const liveSince = (b.mode ?? cur.mode) !== "LIVE" ? null : cur.mode === "LIVE" ? cur.liveSince : new Date().toISOString();
  const config = await saveRoutingConfig({
    ...cur, ...b, liveSince,
    weight: { ...cur.weight, ...(b.weight ?? {}) },
    offices: {
      DETROIT: { ...cur.offices.DETROIT, ...(b.offices?.DETROIT ?? {}) },
      NASHVILLE: { ...cur.offices.NASHVILLE, ...(b.offices?.NASHVILLE ?? {}) },
    },
  }); // the ship-from writer's settings are not touched here (PUT /routing/shipfrom)
  console.log(`Routing settings saved by ${req.user?.email}: mode ${config.mode}, distributor ${config.distributor ? "on" : "off"}`);
  res.json({ status: "success", config, liveAllowed: liveAllowed() });
});

// ── One order's office, changed by hand (the exception path; logged with the reason) ──
const OFFICES: Office[] = ["TEXAS", "DETROIT", "NASHVILLE"];
routingRouter.get("/orders", async (req, res) => {
  const q = String(req.query.q || "").trim().replace(/^#/, "");
  if (q.length < 3) { res.json({ status: "success", orders: [] }); return; }
  const cfg = await getRoutingConfig();
  const rows = await prisma.order.findMany({
    where: { orderName: { in: [q, `#${q}`], mode: "insensitive" } },
    select: { id: true, orderName: true, storeCode: true, isPickup: true, status: true, orderDate: true, displayShippingMethod: true, shipState: true, shipZip: true, routeOffice: true, routeRule: true, routeBy: true, routeAt: true },
    orderBy: { createdAt: "desc" }, take: 5,
  });
  res.json({ status: "success", orders: rows.map((o) => ({ ...o, homeOffice: o.isPickup ? null : defaultOffice(o.storeCode, o.shipState, cfg) })) });
});
// The three actions below change where work goes (or ask DTF Monitor about its file moves):
// like LIVE itself they answer only on a server started with ROUTING_ALLOW_LIVE=1.
const liveOnly: import("express").RequestHandler = (_req, res, next) => {
  if (liveAllowed()) { next(); return; }
  res.status(409).json({ status: "error", message: "Live routing is not switched on for this server" });
};
routingRouter.put("/orders/:id/office", liveOnly, async (req, res) => {
  const office = String(req.body?.office || "").toUpperCase() as Office;
  const reason = String(req.body?.reason || "").trim();
  if (!OFFICES.includes(office)) { res.status(400).json({ status: "error", message: "office must be TEXAS, DETROIT or NASHVILLE" }); return; }
  if (reason.length < 3) { res.status(400).json({ status: "error", message: "a reason is required" }); return; }
  try {
    const out = await setOfficeManually(req.params.id, office, req.user?.email || "admin", reason);
    console.log(`Routing: ${out.orderName} moved ${out.from} → ${out.office} by ${req.user?.email}: ${reason}`);
    res.json({ status: "success", ...out });
  } catch (e) {
    res.status(400).json({ status: "error", message: (e as Error).message });
  }
});

// ── Files: what the distributor on DTF Monitor is doing (waiting files, recent moves) ──
async function monitor(path: string, init?: RequestInit) {
  if (!env.dtfMonitorUrl || !env.dtfMonitorApiKey) throw new Error("DTF Monitor is not configured on this server");
  const r = await fetch(`${env.dtfMonitorUrl.replace(/\/$/, "")}${path}`, {
    ...init, headers: { "X-API-Key": env.dtfMonitorApiKey, "Content-Type": "application/json", ...(init?.headers ?? {}) }, signal: AbortSignal.timeout(15_000),
  });
  const body = (await r.json().catch(() => ({}))) as Record<string, unknown>;
  if (!r.ok) throw new Error(String(body.message || `DTF Monitor answered ${r.status}`));
  return body;
}
routingRouter.get("/files", liveOnly, async (_req, res) => {
  try { res.json({ ...(await monitor("/api/route/status")), status: "success" }); }
  catch (e) { res.status(502).json({ status: "error", message: (e as Error).message }); }
});
// Put files the distributor moved in the last N hours back where they were uploaded. DTF
// Monitor does it in the background and answers at once; GET /routing/files shows the
// progress and the result (`undo`).
routingRouter.post("/files/undo", liveOnly, async (req, res) => {
  const hours = Math.min(72, Math.max(0.1, Number(req.body?.hours) || 0));
  if (!hours) { res.status(400).json({ status: "error", message: "hours required" }); return; }
  try {
    const out = await monitor("/api/route/undo", { method: "POST", body: JSON.stringify({ hours }) });
    console.log(`Routing: undo of the last ${hours} h of file moves requested by ${req.user?.email}`);
    res.json({ ...out, status: "success" });
  } catch (e) { res.status(502).json({ status: "error", message: (e as Error).message }); }
});

// Shadow decisions of the last N days (by order date, Texas days).
routingRouter.get("/report", async (req, res) => {
  const days = Math.min(90, Math.max(1, Number(req.query.days) || 14));
  const from = DateTime.now().setZone("America/Chicago").startOf("day").minus({ days: days - 1 });
  const events = await prisma.routeEvent.findMany({ where: { mode: "SHADOW", orderDate: { gte: from.toJSDate() } }, orderBy: { orderDate: "asc" } });
  const report = await buildReport(events, await priceTable(), days);
  const labels = await prisma.labelPrice.groupBy({ by: ["source", "office"], where: { voided: false }, _count: true, _max: { labelDate: true } });
  res.json({
    status: "success",
    from: from.toISODate(),
    report,
    labels: labels.map((l) => ({ source: l.source, office: l.office, n: l._count, newest: l._max.labelDate })),
    sync: await getSyncState(),
  });
});

// The latest shadow decisions, one line each, to read them against the real orders.
routingRouter.get("/events", async (req, res) => {
  const take = Math.min(500, Math.max(1, Number(req.query.limit) || 100));
  const moved = req.query.moved === "1";
  const mode = req.query.mode === "LIVE" ? "LIVE" : "SHADOW";
  const rows = await prisma.routeEvent.findMany({
    where: { mode, ...(moved ? { NOT: { office: { equals: prisma.routeEvent.fields.defaultOffice } } } : {}) },
    orderBy: { orderDate: "desc" },
    take,
  });
  res.json({
    status: "success",
    events: rows.map((e) => {
      const d = (e.detail ?? {}) as Record<string, unknown>;
      return {
        id: e.id, orderId: e.orderId, orderName: e.orderName, storeCode: e.storeCode, orderDate: e.orderDate,
        office: e.office, defaultOffice: e.defaultOffice, rule: e.rule, saving: e.saving, prodDay: e.prodDay, superseded: e.superseded,
        inches: Math.round(e.dtfInches + e.uvInches),
        reason: d.reason ?? "", service: d.service ?? null, zip: d.zip ?? null, state: d.state ?? null,
        weightLb: d.weightLb ?? null, prices: d.prices ?? {},
      };
    }),
  });
});

// ── Ship-from writer (plan §3.3, stage E1): ShipStation ship-from of the orders sent to Detroit / Nashville ──
routingRouter.get("/shipfrom", async (req, res) => {
  const cfg = await getRoutingConfig(0);
  let locations: { id: number; name: string; place: string }[] = [];
  let detected: Record<string, number | null> | null = null;
  let error: string | null = null;
  if (ssConfigured()) {
    try {
      const acc = await ssAccount();
      locations = acc.warehouses.map((w) => ({ id: w.warehouseId, name: w.warehouseName.trim(), place: [w.originAddress?.city, w.originAddress?.state, w.originAddress?.postalCode].map((x) => (x ?? "").trim()).filter(Boolean).join(" ") }));
      detected = detectWarehouses(acc.warehouses);
    } catch (e) { error = (e as Error).message; }
  } else error = "ShipStation keys are not set on this server";
  res.json({
    status: "success", mode: cfg.shipFrom.mode, effective: effectiveMode(cfg), writeAllowed: shipFromWriteAllowed(),
    warehouses: cfg.shipFrom.warehouses, refreshMinutes: cfg.shipFrom.refreshMinutes, refresh: await getRefreshState(),
    locations, detected, error, state: await getShipFromState(), ...(await shipFromOverview()),
    ...(req.query.q ? { row: await prisma.shipFromSync.findFirst({ where: { orderName: { in: [String(req.query.q), `#${String(req.query.q).replace(/^#/, "")}`], mode: "insensitive" } }, orderBy: { firstAt: "desc" } }) } : {}),
  });
});
// The writer's own settings: mode (OFF | DRY | ON), each office's ShipStation location, and
// how often ShipStation is asked to fetch the stores' new orders (null = never).
routingRouter.put("/shipfrom", async (req, res) => {
  const b = (req.body && typeof req.body === "object" ? req.body : {}) as { mode?: string; warehouses?: Record<string, number | null>; refreshMinutes?: number | null };
  const cur = (await getRoutingConfig(0)).shipFrom;
  const next = {
    mode: (b.mode === "OFF" || b.mode === "DRY" || b.mode === "ON" ? b.mode : cur.mode) as typeof cur.mode,
    warehouses: { ...cur.warehouses, ...(b.warehouses ?? {}) },
    refreshMinutes: "refreshMinutes" in b ? b.refreshMinutes ?? null : cur.refreshMinutes,
  };
  const chosen = [next.warehouses.DETROIT, next.warehouses.NASHVILLE];
  if (next.mode !== "OFF" && chosen.some((id) => !id)) {
    res.status(400).json({ status: "error", message: "Choose the ShipStation ship-from location of Detroit and of Nashville first" });
    return;
  }
  if (chosen.some((id) => id) && ssConfigured()) {
    try {
      const known = new Set((await ssAccount(0)).warehouses.map((w) => w.warehouseId));
      const unknown = chosen.filter((id): id is number => !!id && !known.has(id));
      if (unknown.length) { res.status(400).json({ status: "error", message: `ShipStation has no ship-from location ${unknown.join(", ")}` }); return; }
    } catch (e) { res.status(502).json({ status: "error", message: `ShipStation could not be asked: ${(e as Error).message}` }); return; }
  }
  const config = await saveShipFromSettings(() => next);
  // switching the writer on again is the person's "I have looked" after it stopped itself
  if (cur.mode === "OFF" && config.shipFrom.mode !== "OFF") await clearShipFromHalt();
  console.log(`Ship-from settings saved by ${req.user?.email}: mode ${config.shipFrom.mode}, Detroit ${config.shipFrom.warehouses.DETROIT}, Nashville ${config.shipFrom.warehouses.NASHVILLE}, refresh ${config.shipFrom.refreshMinutes ?? "off"}`);
  res.json({ status: "success", shipFrom: config.shipFrom, effective: effectiveMode(config), writeAllowed: shipFromWriteAllowed() });
});
// One pass now (the job runs it every half minute while the writer is not OFF).
routingRouter.post("/shipfrom/run", async (req, res) => {
  // `now` moves the clock for the rehearsal only — never against the real ShipStation
  const now = ssIsStandIn() && req.body?.now ? new Date(String(req.body.now)) : undefined;
  if (req.body?.fresh) resetShipFromCache();
  if (req.body?.refresh) await refreshStores({ now: now && !isNaN(now.getTime()) ? now : undefined, force: req.body.refresh === "force" });
  res.json({ status: "success", state: await syncShipFrom({ full: true, limit: Math.min(ssIsStandIn() ? 1000 : 50, Number(req.body?.limit) || 8), now: now && !isNaN(now.getTime()) ? now : undefined }) });
});
// Look at one listed order again now.
routingRouter.post("/shipfrom/:id/retry", async (req, res) => {
  const row = await prisma.shipFromSync.findUnique({ where: { id: req.params.id } });
  if (!row) { res.status(404).json({ status: "error", message: "not found" }); return; }
  await prisma.shipFromSync.update({ where: { id: row.id }, data: { state: "WAITING", note: null, tries: 0, reverts: 0, nextAt: new Date(), firstAt: new Date() } });
  res.json({ status: "success" });
});

routingRouter.post("/sync", async (_req, res) => {
  res.json({ status: "success", sync: await syncLabels(true) });
});
