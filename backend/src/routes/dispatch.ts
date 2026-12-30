import { Router } from "express";
import { DateTime } from "luxon";
import { prisma } from "../db";
import { env } from "../env";
import { requireAuth, requireDispatcher } from "../middleware/auth";
import type { Office } from "../services/labelPrices";
import { OFFICE_FOLDERS, OfficeFolder, centerGroup } from "../services/routeFolder";
import { OFFICE_TZ, RoutingConfig, orderContents, productionDay } from "../services/routing";
import { centersOf, getRoutingConfig, moveToCenter } from "../services/routingStore";

// Dispatch screen (docs/routing-plan.md, stage S): for the person who watches every print
// center's output and sends orders from one center to another.
//   part 1 (read only): what waits in each center's Dropbox folders, what its machines have open
//   part 2: find an order by its number, see where its files are, send it to another center;
//           take a sheet off a machine from here (the operator's "release", done remotely)
// DTF Monitor owns the files and the floor queue, so those facts are asked there with the
// shared key; Order Tracker owns the decision (Order.printCenter) and DTF Monitor's file
// distributor follows it. Moving answers only where live routing is allowed (see moveBlock).
export const dispatchRouter = Router();
dispatchRouter.use(requireAuth, requireDispatcher);

async function monitor(path: string, init?: RequestInit): Promise<Record<string, unknown>> {
  if (!env.dtfMonitorUrl || !env.dtfMonitorApiKey) throw new Error("DTF Monitor integration is not configured");
  const r = await fetch(`${env.dtfMonitorUrl.replace(/\/$/, "")}${path}`, {
    ...init, headers: { "X-API-Key": env.dtfMonitorApiKey, "Content-Type": "application/json", ...(init?.headers ?? {}) }, signal: AbortSignal.timeout(30_000),
  });
  const body = (await r.json().catch(() => ({}))) as Record<string, unknown>;
  if (!r.ok) throw new Error(String(body.message || `DTF Monitor responded ${r.status}`));
  return body;
}

dispatchRouter.get("/load", async (req, res) => {
  try {
    const d = await monitor(`/api/route/load${req.query.fresh ? "?fresh=1" : ""}`);
    res.json({ status: "success", now: d.now, distribution: !!d.distribution, offices: d.offices || [], otherFolders: d.otherFolders || [], otherMachines: d.otherMachines || [] });
  } catch (e) {
    res.status(502).json({ status: "error", message: e instanceof Error ? e.message : "DTF Monitor unreachable" });
  }
});

// ── Part 2: one order ─────────────────────────────────────────────────────────
// Like LIVE routing itself, moving changes where work goes: it answers only on a server
// started with ROUTING_ALLOW_LIVE=1 (production is not, until that stage is approved) and
// only while file distribution is on (the office folders are in use).
const moveBlock = (cfg: RoutingConfig): string | null =>
  process.env.ROUTING_ALLOW_LIVE !== "1" ? "Moving orders is not switched on for this server yet"
    : !cfg.distributor ? "File distribution is off: orders can be moved once the office folders are in use"
      : null;

const code = (orderName: string) => orderName.trim().replace(/^#/, "").toUpperCase();
interface TakenSheet { id: number; name: string; machine: string; operator: string; office: string | null; state: "downloaded" | "ripped" | "printed"; at: string; part: number; total: number; inches: number }
interface WaitingFile { name: string; path: string; office: string | null; type: string | null; folder: string; part: number; total: number; inches: number; claimedBy?: { machine: string; operator: string } | null }
interface OrderFiles { waiting: WaitingFile[]; taken: TakenSheet[]; distribution: boolean }
const filesOf = async (orderName: string, fresh = false) =>
  (await monitor(`/api/route/order?code=${encodeURIComponent(code(orderName))}${fresh ? "&fresh=1" : ""}`)) as unknown as OrderFiles;

// Nothing about the files stops the dispatcher (decision 2026-12-29): a sheet on a machine is
// released from this screen, a partly printed order may be finished elsewhere. The screen
// shows those facts before the move is confirmed; only a cancelled order is refused.
const openSheets = (f: OrderFiles) => f.taken.filter((t) => t.state !== "printed");
const machinesOf = (rows: { machine: string }[]) => [...new Set(rows.map((r) => r.machine))].join(", ");

/** Take sheets off their machines (DTF Monitor puts each file back in the folder it was downloaded from). */
async function releaseSheets(ids: number[], by: string): Promise<string | null> {
  if (!ids.length) return null;
  const r = (await monitor("/api/route/release", { method: "POST", body: JSON.stringify({ ids, by }) })) as { released?: { id: number; ok: boolean; error?: string; machine?: string; name?: string }[] };
  const bad = (r.released ?? []).filter((x) => !x.ok);
  return bad.length ? bad.map((x) => `${x.name ?? x.id} on ${x.machine ?? "its machine"}: ${x.error ?? "not released"}`).join("; ") : null;
}

const SELECT = {
  id: true, orderName: true, storeCode: true, isPickup: true, displayShippingMethod: true, shipState: true, shipZip: true, status: true,
  printStatus: true, orderDate: true, urgent: true, rush: true, lineItems: true, routeOffice: true, routeRule: true, printCenter: true, printCenterAt: true, printCenterBy: true,
} as const;

dispatchRouter.get("/orders", async (req, res) => {
  const q = String(req.query.q || "").trim().replace(/^#/, "");
  if (q.length < 3) { res.json({ status: "success", orders: [] }); return; }
  const cfg = await getRoutingConfig();
  const find = (where: object) => prisma.order.findMany({ where, select: SELECT, orderBy: { createdAt: "desc" }, take: 5 });
  let rows = await find({ orderName: { in: [q, `#${q}`], mode: "insensitive" } });
  if (!rows.length && q.length >= 4) rows = await find({ orderName: { endsWith: q, mode: "insensitive" } }); // "23756" finds #PRO23756
  const block = moveBlock(cfg);

  // what the label would cost from each origin (the engine's own estimate for this order), when it has one
  const events = rows.length ? await prisma.routeEvent.findMany({
    where: { orderId: { in: rows.map((o) => o.id) }, mode: { in: ["SHADOW", "LIVE"] } }, orderBy: { at: "desc" }, select: { orderId: true, rule: true, detail: true, at: true },
  }) : [];
  const now = DateTime.now();
  const day = (g: Office) => (g === "TEXAS" ? null : productionDay(now.setZone(OFFICE_TZ[g]), cfg.offices[g]));
  const clock = Object.fromEntries((["TEXAS", "DETROIT", "NASHVILLE"] as Office[]).map((g) => {
    const local = now.setZone(OFFICE_TZ[g]);
    return [g, { time: local.toFormat("HH:mm"), today: local.toISODate(), productionDay: day(g) }];
  }));

  const orders = await Promise.all(rows.map(async (o) => {
    const c = centersOf(o, cfg);
    const contents = orderContents(o.lineItems);
    const mine = events.filter((e) => e.orderId === o.id);
    const priced = mine.find((e) => e.rule !== "DISPATCH" && e.rule !== "MANUAL" && e.detail && typeof e.detail === "object" && "prices" in (e.detail as object));
    const prices: Record<string, number | null> = {};
    for (const [off, est] of Object.entries(((priced?.detail as { prices?: Record<string, { price?: number } | null> } | undefined)?.prices) ?? {})) prices[off] = est?.price ?? null;
    const last = mine.find((e) => e.rule === "DISPATCH");
    const ld = (last?.detail ?? {}) as { from?: string; to?: string; by?: string; reason?: string };
    let files: OrderFiles | null = null, filesError: string | null = null;
    try { files = await filesOf(o.orderName); } catch (e) { filesError = (e as Error).message; }
    const cannot = o.status === "CANCELLED" ? "the order is cancelled" : filesError ? "DTF Monitor cannot be reached, so it is not known where the files are" : null;
    return {
      id: o.id, orderName: o.orderName, storeCode: o.storeCode, isPickup: o.isPickup, shippingMethod: o.displayShippingMethod, shipState: o.shipState, shipZip: o.shipZip,
      status: o.status, printStatus: o.printStatus, orderDate: o.orderDate, urgent: o.urgent, rush: o.rush,
      inches: Math.round(contents.dtfInches + contents.uvInches), garment: contents.tshirt,
      center: c.now, centerByRules: c.byRules, centerWhy: c.why, group: c.now ? centerGroup(c.now) : null,
      moved: o.printCenter ? { by: o.printCenterBy, at: o.printCenterAt, from: ld.from ?? null, to: o.printCenter, note: ld.reason ?? "" } : null,
      prices, waiting: files?.waiting ?? [], taken: files?.taken ?? [], filesError, cannotMove: cannot,
    };
  }));
  res.json({ status: "success", orders, centers: OFFICE_FOLDERS.map((name) => ({ name, group: centerGroup(name) })), clock, canMove: !block, moveBlock: block });
});

dispatchRouter.post("/orders/:id/move", async (req, res) => {
  const center = String(req.body?.center || "") as OfficeFolder;
  const note = String(req.body?.note || "").trim();
  const by = req.user?.email || "dispatcher";
  if (!OFFICE_FOLDERS.includes(center)) { res.status(400).json({ status: "error", message: `center must be one of ${OFFICE_FOLDERS.join(", ")}` }); return; }
  const cfg = await getRoutingConfig(0);
  const block = moveBlock(cfg);
  if (block) { res.status(409).json({ status: "error", message: block }); return; }
  const o = await prisma.order.findUnique({ where: { id: req.params.id }, select: SELECT });
  if (!o) { res.status(404).json({ status: "error", message: "order not found" }); return; }
  if (o.status === "CANCELLED") { res.status(400).json({ status: "error", message: "the order is cancelled" }); return; }
  if (centersOf(o, cfg).now === center) { res.status(400).json({ status: "error", message: `the order is already with ${center}` }); return; } // before anything is released
  // Where the sheets are, asked fresh right before the change.
  let files: OrderFiles;
  try { files = await filesOf(o.orderName, true); }
  catch (e) { res.status(502).json({ status: "error", message: `DTF Monitor cannot be reached (${(e as Error).message}); nothing was changed` }); return; }
  // Sheets on a machine go with the order only when the dispatcher was shown them and agreed
  // (release: true) — a screen that is a minute old must not take work off a machine unseen.
  const open = openSheets(files);
  if (open.length && req.body?.release !== true) {
    res.status(409).json({ status: "error", needsRelease: true, message: `${o.orderName}: ${open.length} sheet${open.length > 1 ? "s are" : " is"} on ${machinesOf(open)} now. Look at the order again and confirm taking ${open.length > 1 ? "them" : "it"} off the machine` });
    return;
  }
  try {
    const failed = await releaseSheets(open.map((t) => t.id), by);
    if (failed) { res.status(502).json({ status: "error", message: `Could not take a sheet off its machine (${failed}); the order was not moved` }); return; }
    const out = await moveToCenter(o.id, center, by, note);
    console.log(`Dispatch: ${out.orderName} moved ${out.from ?? "?"} → ${out.to} by ${by}${note ? `: ${note}` : ""} (${files.waiting.length} waiting, ${open.length} released from ${machinesOf(open) || "-"})`);
    // Ask the distributor to act now; if this call is lost its next pass (15 s) does the same.
    let acted = true;
    try { await monitor("/api/route/scan", { method: "POST" }); } catch { acted = false; }
    res.json({ status: "success", ...out, files: files.waiting.length + open.length, released: open.length, acted });
  } catch (e) {
    res.status(400).json({ status: "error", message: (e as Error).message });
  }
});

// Remote release: take sheets of this order off the machines that downloaded them, without
// moving the order. The files return to the folder they were taken from.
dispatchRouter.post("/orders/:id/release", async (req, res) => {
  const ids = Array.isArray(req.body?.ids) ? (req.body.ids as unknown[]).map(Number).filter((x) => Number.isInteger(x)) : [];
  if (!ids.length) { res.status(400).json({ status: "error", message: "ids required" }); return; }
  const o = await prisma.order.findUnique({ where: { id: req.params.id }, select: { id: true, orderName: true } });
  if (!o) { res.status(404).json({ status: "error", message: "order not found" }); return; }
  try {
    const open = openSheets(await filesOf(o.orderName, true));
    const mine = open.filter((t) => ids.includes(t.id));
    if (!mine.length) { res.status(409).json({ status: "error", message: "that sheet is no longer on a machine (released or printed in the meantime)" }); return; }
    const failed = await releaseSheets(mine.map((t) => t.id), req.user?.email || "dispatcher");
    if (failed) { res.status(502).json({ status: "error", message: `Could not release: ${failed}` }); return; }
    console.log(`Dispatch: ${o.orderName} — ${mine.length} sheet(s) released from ${machinesOf(mine)} by ${req.user?.email}`);
    res.json({ status: "success", orderName: o.orderName, released: mine.length, machines: machinesOf(mine) });
  } catch (e) {
    res.status(502).json({ status: "error", message: `DTF Monitor cannot be reached (${(e as Error).message}); nothing was changed` });
  }
});
