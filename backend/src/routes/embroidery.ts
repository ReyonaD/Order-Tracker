// Etsy work pages (Embroidery, Custom DTF, Laser, Apparel): one table of ShipStation orders,
// filtered by work type (?kind=…, default EMBROIDERY). Design links from Dropbox, PRINTED from
// a packing-slip barcode scan; the manual columns per kind are in config/etsyKinds.ts.
// The path stays /embroidery because the EMBROIDERY role is confined to it (middleware/auth.ts).
import { Request, Response, Router } from "express";
import { z } from "zod";
import { Prisma } from "@prisma/client";
import { DateTime } from "luxon";
import { prisma } from "../db";
import { requireAuth, requireEmbroidery } from "../middleware/auth";
import { fetchByOrderNumber, reclassifyAll, ssConfigured, syncShipStation, syncStatus } from "../services/embroiderySync";
import { startTrackingCheck, trackingJob, v2Configured } from "../services/trackingCheck";
import { dbxConfigured, dbxStatus, syncDropbox, temporaryLink } from "../services/embroideryDropbox";
import { KINDS, KIND_VIEWS, Kind, REAL_COLUMNS, isKind, manualKeys } from "../config/etsyKinds";

export const embroideryRouter = Router();
embroideryRouter.use(requireAuth, requireEmbroidery);

// Express 4 doesn't catch async errors: answer 500 instead of leaving the request hanging
type H = (req: Request, res: Response) => Promise<void>;
const safe = (h: H) => (req: Request, res: Response) => h(req, res).catch((e) => {
  console.error("Etsy:", e);
  if (!res.headersSent) res.status(500).json({ status: "error", message: (e as Error).message });
});

const PAGE = 200;
const READY_DESIGN = "READY DESIGN";
const CANCELED = "CANCELED";
const kindOf = (req: Request): Kind => (isKind(req.query.kind) ? req.query.kind : isKind(req.body?.kind) ? req.body.kind : "EMBROIDERY");

const userName = async (id: string) => (await prisma.user.findUnique({ where: { id }, select: { name: true } }))?.name ?? null;

/** Attach this page's Dropbox design files (its own folder only) and the resend count. */
async function withDesigns<T extends { orderNumber: string }>(orders: T[], kind: Kind) {
  const files = await prisma.embDesignFile.findMany({
    where: { kind, orderNumber: { in: [...new Set(orders.map((o) => o.orderNumber))] } },
    select: { id: true, name: true, orderNumber: true, uploadedAt: true }, orderBy: { uploadedAt: "asc" },
  });
  // the same Etsy order number more than once in ShipStation = sent again with a new label
  // (a faulty product replaced); every row of it gets a "resend" marker
  const dups = await prisma.embOrder.groupBy({
    by: ["orderNumber"], where: { orderNumber: { in: [...new Set(orders.map((o) => o.orderNumber))] } }, _count: { _all: true },
  });
  const copies = new Map(dups.map((d) => [d.orderNumber, d._count._all]));
  return orders.map((o) => ({ ...o, designs: files.filter((f) => f.orderNumber === o.orderNumber), copies: copies.get(o.orderNumber) ?? 1 }));
}

// The floor buys every label in the morning, then produces: "To do" = label created
// (ShipStation status "shipped") and not printed yet. Labels bought before a page went live
// were handled elsewhere and stay out of To do: EMB_TODO_FROM (YYYY-MM-DD) for every kind,
// EMB_TODO_FROM_<KIND> (e.g. EMB_TODO_FROM_LASER) for one kind.
const todoFrom = (kind: Kind) => new Date(`${process.env[`EMB_TODO_FROM_${kind}`] || process.env.EMB_TODO_FROM || "2026-11-01"}T00:00:00-08:00`);
const notDone: Prisma.EmbOrderWhereInput = { OR: [{ printStatus: null }, { printStatus: { notIn: ["PRINTED", "CANCELED"] } }] };
const baseView = (kind: Kind): Record<string, Prisma.EmbOrderWhereInput> => {
  const from = todoFrom(kind);
  return {
    todo: { AND: [notDone, { ssStatus: "shipped", shippedAt: { gte: from } }] },
    nolabel: { AND: [notDone, { ssStatus: { notIn: ["shipped", "cancelled"] } }] },
    // a ready-made design needs no file in Dropbox
    nodesign: { AND: [notDone, { OR: [{ ssStatus: "shipped", shippedAt: { gte: from } }, { ssStatus: { notIn: ["shipped", "cancelled"] } }] },
      { OR: [{ designStatus: null }, { designStatus: { not: READY_DESIGN } }] }] },
    printed: { printStatus: "PRINTED" },
    labelled: { ssStatus: "shipped" },
    cancelled: { OR: [{ ssStatus: "cancelled" }, { printStatus: "CANCELED" }, { orderStatus: "CANCELED" }] },
    all: {},
  };
};
// A page can start on a date: orders bought before it were tracked elsewhere and stay out of
// every list of that page (searching still finds them). Embroidery has no start. Texas
// midnight; EMB_LIST_FROM_<KIND>=YYYY-MM-DD moves it, any other value ("off") removes it.
const LIST_FROM: Partial<Record<Kind, string>> = { CUSTOM_DTF: "2027-01-01", LASER: "2027-01-01", APPAREL: "2027-01-01" };
export const listFrom = (kind: Kind): Date | null => {
  const v = (process.env[`EMB_LIST_FROM_${kind}`] ?? LIST_FROM[kind] ?? "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) return null;
  const d = DateTime.fromISO(v, { zone: "America/Chicago" });
  return d.isValid ? d.startOf("day").toJSDate() : null;
};
const viewWhere = (kind: Kind, view: string, searching = false): Prisma.EmbOrderWhereInput => {
  const from = searching ? null : listFrom(kind);
  return { AND: [{ kinds: { has: kind } }, baseView(kind)[view], from ? { orderDate: { gte: from } } : {}] };
};
const OLDEST_FIRST = new Set(["todo", "nolabel", "nodesign"]);

// Column-header sorting (?sort=<key>&dir=asc|desc). Empty manual values sort last either way.
// "design" (number of design files) isn't a column: those rows are sorted in JS below.
type Dir = "asc" | "desc";
const nullsLast = (dir: Dir) => ({ sort: dir, nulls: "last" as const });
const SORT_BY: Record<string, (dir: Dir) => Prisma.EmbOrderOrderByWithRelationInput[]> = {
  date: (dir) => [{ orderDate: dir }],
  order: (dir) => [{ orderNumber: dir }],
  shop: (dir) => [{ shopName: nullsLast(dir) }],
  customerService: (dir) => [{ customerService: nullsLast(dir) }],
  orderStatus: (dir) => [{ orderStatus: nullsLast(dir) }],
  product: (dir) => [{ products: dir }],
  designStatus: (dir) => [{ designStatus: nullsLast(dir) }],
  logoOrText: (dir) => [{ logoOrText: nullsLast(dir) }],
  printStatus: (dir) => [{ printStatus: nullsLast(dir) }],
  preparedBy: (dir) => [{ preparedBy: nullsLast(dir) }],
  printDate: (dir) => [{ printedAt: nullsLast(dir) }],
  // label created: shipped (YES) / cancelled / awaiting, then by the ship-by date
  label: (dir) => [{ ssStatus: dir }, { shipByDate: nullsLast(dir) }],
  tracking: (dir) => [{ trackStatus: nullsLast(dir) }, { trackEventAt: nullsLast(dir) }],
};

/** The list a page shows: work type + view + shop + search (+ tracking statuses, "DE,IT"). */
function listWhere(src: Record<string, unknown>, kind: Kind): { where: Prisma.EmbOrderWhereInput; view: string } {
  const views = KIND_VIEWS[kind];
  const view = views.includes(String(src.view)) ? String(src.view) : "todo";
  const shop = String(src.shop ?? "").trim();
  const q = String(src.q ?? "").trim();
  const track = String(src.track ?? "").split(",").map((t) => t.trim()).filter((t) => /^[A-Z]{2,3}$/.test(t));
  const where: Prisma.EmbOrderWhereInput = {
    AND: [
      viewWhere(kind, view, !!q),
      shop ? { shopName: shop } : {},
      track.length ? { trackStatus: { in: track } } : {},
      q ? { OR: [
        { orderNumber: { contains: q } },
        { customerName: { contains: q, mode: "insensitive" } },
        { shopName: { contains: q, mode: "insensitive" } },
        { products: { contains: q, mode: "insensitive" } },
        { note: { contains: q, mode: "insensitive" } },
        { trackingNumber: { contains: q } },
      ] } : {},
    ],
  };
  return { where, view };
}

embroideryRouter.get("/orders", safe(async (req, res) => {
  const kind = kindOf(req);
  const { where, view } = listWhere(req.query as Record<string, unknown>, kind);
  const page = Math.max(1, Number(req.query.page) || 1);
  const sort = String(req.query.sort ?? "");
  const dir: Dir = req.query.dir === "desc" ? "desc" : "asc";
  const defaultBy: Prisma.EmbOrderOrderByWithRelationInput = { orderDate: OLDEST_FIRST.has(view) ? "asc" : "desc" };
  const orderBy = SORT_BY[sort] ? [...SORT_BY[sort](dir), defaultBy] : [defaultBy];
  if (view === "nodesign" || sort === "design") {
    // the whole list in memory: "no design yet" needs the file table, "design" sorts by it
    const all = await prisma.embOrder.findMany({ where, orderBy });
    const counts = new Map<string, number>();
    for (const f of await prisma.embDesignFile.findMany({
      where: { kind, orderNumber: { in: all.map((o) => o.orderNumber) } }, select: { orderNumber: true },
    })) if (f.orderNumber) counts.set(f.orderNumber, (counts.get(f.orderNumber) ?? 0) + 1);
    let rows = view === "nodesign" ? all.filter((o) => !counts.has(o.orderNumber)) : all;
    if (sort === "design") {
      const n = (o: { orderNumber: string }) => counts.get(o.orderNumber) ?? 0;
      rows = [...rows].sort((a, b) => (dir === "asc" ? n(a) - n(b) : n(b) - n(a)));
    }
    res.json({ status: "success", total: rows.length, pageSize: PAGE, orders: await withDesigns(rows.slice((page - 1) * PAGE, page * PAGE), kind) });
    return;
  }
  const [total, orders] = await Promise.all([
    prisma.embOrder.count({ where }),
    prisma.embOrder.findMany({ where, orderBy, skip: (page - 1) * PAGE, take: PAGE }),
  ]);
  res.json({ status: "success", total, pageSize: PAGE, orders: await withDesigns(orders, kind) });
}));

embroideryRouter.get("/meta", safe(async (req, res) => {
  const kind = kindOf(req);
  const [options, shops, todo, nolabel, kindCounts] = await Promise.all([
    prisma.embOption.findMany({ where: { kind }, orderBy: [{ column: "asc" }, { position: "asc" }, { value: "asc" }] }),
    prisma.embOrder.findMany({ where: { kinds: { has: kind } }, distinct: ["shopName"], select: { shopName: true }, orderBy: { shopName: "asc" } }),
    prisma.embOrder.count({ where: viewWhere(kind, "todo") }),
    prisma.embOrder.count({ where: viewWhere(kind, "nolabel") }),
    // To do per work type, for the sidebar / tabs
    Promise.all(KINDS.map(async (k) => [k, await prisma.embOrder.count({ where: viewWhere(k, "todo") })] as const)),
  ]);
  res.json({
    status: "success", kind, options,
    shops: shops.map((s) => s.shopName).filter(Boolean),
    counts: { todo, nolabel },
    todoByKind: Object.fromEntries(kindCounts),
    // ShipStation has no direct order link; its order search by number is the closest.
    // The ship## host differs per account: SS_WEB_URL (e.g. https://ship11.shipstation.com).
    // the page's lists start here (null = no start); the page says so above the table
    listFrom: listFrom(kind)?.toISOString() ?? null,
    ssWebUrl: (process.env.SS_WEB_URL || "https://ship.shipstation.com").replace(/\/+$/, ""),
    sync: {
      shipstation: { configured: ssConfigured(), last: syncStatus() },
      dropbox: { configured: dbxConfigured(kind), last: dbxStatus(kind) },
    },
    tracking: { configured: v2Configured() },
  });
}));

// ── Check tracking (carrier status of each order's label) ────────────────────
/** Progress of the running check + how the current list's orders stand (counts per status). */
embroideryRouter.get("/tracking/status", safe(async (req, res) => {
  const kind = kindOf(req);
  const { where } = listWhere({ ...req.query, track: "" }, kind);
  const [groups, last] = await Promise.all([
    prisma.embOrder.groupBy({ by: ["trackStatus"], where: { AND: [where, { trackCheckedAt: { not: null } }] }, _count: { _all: true } }),
    prisma.embOrder.aggregate({ where, _max: { trackCheckedAt: true }, _count: { _all: true } }),
  ]);
  res.json({
    status: "success", job: trackingJob(),
    summary: Object.fromEntries(groups.map((g) => [g.trackStatus ?? "UN", g._count._all])),
    checkedAt: last._max.trackCheckedAt, total: last._count._all,
  });
}));

/** Start a check over the labelled orders of the list (kind, view, shop, q). */
embroideryRouter.post("/tracking/check", safe(async (req, res) => {
  if (!v2Configured()) { res.status(503).json({ status: "error", message: "ShipStation v2 API key (SS_V2_API_KEY) is not set" }); return; }
  if (trackingJob().running) { res.status(409).json({ status: "error", message: "A tracking check is already running", job: trackingJob() }); return; }
  const kind = kindOf(req);
  const { where } = listWhere({ ...req.body, track: "" }, kind);
  const orders = await prisma.embOrder.findMany({ where: { AND: [where, { ssStatus: "shipped" }] }, select: { id: true } });
  res.json({ status: "success", job: startTrackingCheck(kind, orders.map((o) => o.id)) });
}));

/** Mark every open order of the list whose tracking status is one of `track` (e.g. "DE,IT") PRINTED. */
embroideryRouter.post("/tracking/mark-printed", safe(async (req, res) => {
  const kind = kindOf(req);
  const track = String(req.body?.track ?? "");
  if (!track) { res.status(400).json({ status: "error", message: "Pick at least one tracking status" }); return; }
  const { where } = listWhere({ ...req.body, track }, kind);
  const r = await prisma.embOrder.updateMany({
    where: { AND: [where, notDone, { trackStatus: { not: null } }] },
    data: { printStatus: "PRINTED", printedAt: new Date(), printedBy: await userName(req.user!.id) },
  });
  res.json({ status: "success", marked: r.count });
}));

const Patch = z.object({
  field: z.string().min(1).max(40),
  value: z.string().max(4000).nullable(),
});
embroideryRouter.patch("/orders/:id", safe(async (req, res) => {
  const kind = kindOf(req);
  const p = Patch.safeParse(req.body);
  if (!p.success || (p.data.field !== "note" && !manualKeys(kind).has(p.data.field))) { res.status(400).json({ status: "error", message: "Invalid field" }); return; }
  const field = p.data.field;
  const value = p.data.value?.trim() || null;
  const prev = await prisma.embOrder.findUnique({ where: { id: req.params.id }, select: { orderStatus: true, printStatus: true, fields: true } });
  if (!prev) { res.status(404).json({ status: "error", message: "Order not found" }); return; }
  const data: Prisma.EmbOrderUpdateInput = {};
  if (field === "note" || REAL_COLUMNS.has(field)) {
    Object.assign(data, { [field]: value });
  } else {
    // a per-kind column that isn't a real column: merge into the JSON bag
    const bag = { ...((prev.fields as Record<string, unknown>) ?? {}) };
    if (value === null) delete bag[field]; else bag[field] = value;
    data.fields = bag as Prisma.InputJsonValue;
  }
  if (field === "printStatus") {
    Object.assign(data, value === "PRINTED" ? { printedAt: new Date(), printedBy: await userName(req.user!.id) } : { printedAt: null, printedBy: null });
  }
  // CANCELED is one state: set (or cleared) in order status or print status, the other follows
  const twin = field === "orderStatus" ? "printStatus" : field === "printStatus" ? "orderStatus" : null;
  if (twin) {
    if (value === CANCELED) {
      data[twin] = CANCELED;
      if (twin === "printStatus") Object.assign(data, { printedAt: null, printedBy: null });
    } else if (prev[field as "orderStatus" | "printStatus"] === CANCELED && prev[twin] === CANCELED) {
      data[twin] = null;
    }
  }
  const order = await prisma.embOrder.update({ where: { id: req.params.id }, data });
  res.json({ status: "success", order: (await withDesigns([order], kindOf(req)))[0] });
}));

/**
 * Which record a scanned order number means when ShipStation has it more than once (the
 * product was sent again): the newest one that still has to be produced. All printed →
 * the newest (answered "already printed").
 */
export function scanTarget<T extends { printStatus: string | null; ssStatus: string; orderDate: Date }>(orders: T[]): T {
  const newest = [...orders].sort((a, b) => b.orderDate.getTime() - a.orderDate.getTime());
  return newest.find((o) => o.printStatus !== "PRINTED" && o.printStatus !== CANCELED && o.ssStatus !== "cancelled")
    ?? newest.find((o) => o.printStatus !== "PRINTED") ?? newest[0];
}

/** Packing-slip barcode → PRINTED (any work type). */
embroideryRouter.post("/scan", safe(async (req, res) => {
  const raw = String(req.body?.code ?? "").trim();
  // ShipStation's own "Scan to View" barcode ([Barcode] on a packing slip) reads ^#^<orderId>^
  const ss = raw.match(/^\^#\^(\d+)\^?$/);
  const code = ss ? ss[1] : raw.replace(/^#/, "");
  if (!code) { res.status(400).json({ status: "error", message: "Empty code" }); return; }
  // the barcode is the order number; ShipStation's own order id is accepted too
  const asId = /^\d{1,10}$/.test(code) && Number(code) <= 2147483647 ? [{ ssOrderId: Number(code) }] : [];
  const find = () => prisma.embOrder.findMany({ where: { OR: [{ orderNumber: code }, ...asId] } });
  let orders = await find();
  if (!orders.length) {
    // scanned before the next sync picked it up
    try { if (await fetchByOrderNumber(code)) orders = await find(); }
    catch (e) { console.warn("Etsy scan lookup:", (e as Error).message); }
  }
  if (!orders.length) { res.json({ status: "success", result: "unknown", code }); return; }
  const o = scanTarget(orders);
  if (o.printStatus === "PRINTED") {
    res.json({ status: "success", result: "already", code, order: o });
    return;
  }
  const updated = await prisma.embOrder.update({
    where: { id: o.id }, data: { printStatus: "PRINTED", printedAt: new Date(), printedBy: await userName(req.user!.id) },
  });
  res.json({ status: "success", result: o.ssStatus === "cancelled" ? "cancelled" : "printed", code, order: updated });
}));

// ── Dropdown choices (per kind + column) ─────────────────────────────────────
// A new choice without a colour gets one that no other choice of the column uses yet (grey pills
// all look the same); when the palette is used up, a random one of it.
export const OPTION_PALETTE = [
  "#fdba74", "#67e8f9", "#f9a8d4", "#c4b5fd", "#86efac", "#fcd34d", "#93c5fd", "#5eead4",
  "#d8b4fe", "#fda4af", "#bef264", "#a5b4fc", "#fb923c", "#38bdf8", "#e879f9", "#facc15",
];
async function pickColor(kind: Kind, column: string) {
  const used = new Set((await prisma.embOption.findMany({ where: { kind, column }, select: { color: true } })).map((o) => o.color.toLowerCase()));
  const free = OPTION_PALETTE.filter((c) => !used.has(c));
  const pool = free.length ? free : OPTION_PALETTE;
  return pool[Math.floor(Math.random() * pool.length)];
}
const Opt = z.object({ column: z.string().min(1).max(40), value: z.string().trim().min(1).max(60), color: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional() });
embroideryRouter.post("/options", safe(async (req, res) => {
  const kind = kindOf(req);
  const p = Opt.safeParse(req.body);
  if (!p.success || !manualKeys(kind).has(p.data.column)) { res.status(400).json({ status: "error", message: "Invalid option" }); return; }
  const position = await prisma.embOption.count({ where: { kind, column: p.data.column } });
  const color = p.data.color ?? (await pickColor(kind, p.data.column));
  const option = await prisma.embOption.upsert({
    where: { kind_column_value: { kind, column: p.data.column, value: p.data.value } },
    create: { kind, column: p.data.column, value: p.data.value, color, position },
    update: p.data.color ? { color: p.data.color } : {},
  });
  res.json({ status: "success", option });
}));

embroideryRouter.patch("/options/:id", safe(async (req, res) => {
  const color = String(req.body?.color ?? "");
  if (!/^#[0-9a-fA-F]{6}$/.test(color)) { res.status(400).json({ status: "error", message: "Invalid color" }); return; }
  await prisma.embOption.update({ where: { id: req.params.id }, data: { color } }).catch(() => null);
  res.json({ status: "success" });
}));

embroideryRouter.delete("/options/:id", safe(async (req, res) => {
  await prisma.embOption.delete({ where: { id: req.params.id } }).catch(() => null);
  res.json({ status: "success" });
}));

// ── Work-type rules (which item is embroidery / custom DTF / laser / apparel) ─
embroideryRouter.get("/rules", safe(async (_req, res) => {
  res.json({ status: "success", rules: await prisma.embKindRule.findMany({ orderBy: [{ position: "asc" }, { createdAt: "asc" }] }) });
}));
const RuleIn = z.object({ kind: z.enum(["EMBROIDERY", "CUSTOM_DTF", "LASER", "APPAREL", "DTF_TRANSFER"]), field: z.enum(["sku", "name"]), pattern: z.string().trim().min(1).max(300), position: z.number().int().optional() });
embroideryRouter.post("/rules", safe(async (req, res) => {
  const p = RuleIn.safeParse(req.body);
  if (!p.success) { res.status(400).json({ status: "error", message: "Invalid rule" }); return; }
  try { new RegExp(p.data.pattern, "i"); } catch { res.status(400).json({ status: "error", message: "Invalid pattern" }); return; }
  const position = p.data.position ?? (((await prisma.embKindRule.aggregate({ _max: { position: true } }))._max.position ?? 0) + 10);
  const rule = await prisma.embKindRule.create({ data: { ...p.data, position } });
  res.json({ status: "success", rule });
}));
embroideryRouter.patch("/rules/:id", safe(async (req, res) => {
  const p = RuleIn.partial().safeParse(req.body);
  if (!p.success) { res.status(400).json({ status: "error", message: "Invalid rule" }); return; }
  if (p.data.pattern) { try { new RegExp(p.data.pattern, "i"); } catch { res.status(400).json({ status: "error", message: "Invalid pattern" }); return; } }
  const rule = await prisma.embKindRule.update({ where: { id: req.params.id }, data: p.data }).catch(() => null);
  if (!rule) { res.status(404).json({ status: "error", message: "Rule not found" }); return; }
  res.json({ status: "success", rule });
}));
embroideryRouter.delete("/rules/:id", safe(async (req, res) => {
  await prisma.embKindRule.delete({ where: { id: req.params.id } }).catch(() => null);
  res.json({ status: "success" });
}));
/** Apply the rules again to every stored order (after editing them). */
embroideryRouter.post("/reclassify", safe(async (_req, res) => {
  res.json({ status: "success", changed: await reclassifyAll() });
}));

/** An order that the sync skipped (or hasn't reached yet): pull it from ShipStation by number. */
embroideryRouter.post("/import", safe(async (req, res) => {
  const orderNumber = String(req.body?.orderNumber ?? "").trim();
  if (!/^[\w-]{3,40}$/.test(orderNumber)) { res.status(400).json({ status: "error", message: "Invalid order number" }); return; }
  const found = await fetchByOrderNumber(orderNumber);
  res.json({ status: "success", found, orderNumber });
}));

embroideryRouter.post("/sync", safe(async (req, res) => {
  await Promise.all([syncShipStation(), syncDropbox()]);
  res.json({ status: "success", shipstation: syncStatus(), dropbox: dbxStatus(kindOf(req)) });
}));

/** Opens a design file (auth via ?token=, so it works as a plain link). */
embroideryRouter.get("/design/:id", safe(async (req, res) => {
  const f = await prisma.embDesignFile.findUnique({ where: { id: req.params.id } });
  if (!f) { res.status(404).json({ status: "error", message: "File not found" }); return; }
  try {
    res.redirect(await temporaryLink(f.path));
  } catch (e) {
    res.status(502).json({ status: "error", message: (e as Error).message });
  }
}));

// ShipStation every 3 minutes, Dropbox every minute
let started = false;
export function startEmbroideryJobs() {
  if (started) return;
  started = true;
  setTimeout(() => { syncShipStation(); syncDropbox(); }, 8000).unref();
  setInterval(() => syncShipStation(), 3 * 60_000).unref();
  setInterval(() => syncDropbox(), 60_000).unref();
}
