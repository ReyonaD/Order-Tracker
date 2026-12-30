// "Where does this print file go?" — the answer DTF Monitor's file distributor asks for
// (plan §3.2). Order Tracker decides the folder; DTF Monitor only moves the file there.
// Nothing here guesses: a file whose order cannot be placed gets a reason instead of a folder.
import { prisma } from "../db";
import type { Office } from "./labelPrices";
import { defaultOffice, orderContents } from "./routing";
import { getRoutingConfig, recordDecision } from "./routingStore";
import { OFFICE_FOLDERS, OfficeFolder, targetFolder } from "./routeFolder";

export interface RouteFile { name: string; code: string }
export interface RouteAnswer {
  name: string;
  code: string;
  status: "ok" | "no_code" | "no_order" | "cancelled" | "cannot_place";
  why: string;
  folder?: string; // "Detroit/SHIPPING"
  office?: string; // "Detroit"
  type?: string; // GLITTER | GLOW | PICKUP | SHIPPING | UV
  orderName?: string;
  storeCode?: string;
  pickup?: boolean;
  engineOffice?: string | null; // TEXAS | DETROIT | NASHVILLE when the order has a live assignment
  rule?: string | null;
  manual?: boolean;
  dispatched?: boolean; // a dispatcher sent the order to this print center (checked then: no sheet on a machine)
  takenBy?: string[]; // machines that already downloaded / printed a sheet of this order
  printedMachine?: string | null; // machine of the first printed sheet (reprints follow it)
}

const norm = (s: string) => s.trim().replace(/^#/, "").toUpperCase();

export async function routeFiles(files: RouteFile[]): Promise<{ mode: string; distributor: boolean; files: RouteAnswer[] }> {
  const cfg = await getRoutingConfig();
  const codes = [...new Set(files.map((f) => norm(f.code)).filter(Boolean))];
  const select = {
    id: true, orderName: true, storeCode: true, isPickup: true, displayShippingMethod: true, status: true, lineItems: true,
    shipState: true, routeOffice: true, routeRule: true, routeBy: true, machineName: true, printCenter: true,
    sheets: { select: { machine: true, printedAt: true, lastReprintMachine: true } },
  } as const;
  const find = () => prisma.order.findMany({
    where: { orderName: { in: codes.flatMap((c) => [c, `#${c}`]), mode: "insensitive" } }, select, orderBy: { createdAt: "asc" },
  });
  let orders = codes.length ? await find() : [];

  // LIVE: a shipping order that has no assignment yet (its webhook is still being worked
  // on, or it arrived while the engine was briefly unreachable) gets one now, before any of
  // its files moves.
  if (cfg.mode === "LIVE") {
    const pending = orders.filter((o) => !o.isPickup && !o.routeOffice && o.status !== "CANCELLED");
    for (const o of pending) await recordDecision(o.id);
    if (pending.length) orders = await find();
  }
  const byCode = new Map(orders.map((o) => [norm(o.orderName), o])); // the newest order of a name wins

  const out = files.map((f): RouteAnswer => {
    const code = norm(f.code);
    if (!code) return { name: f.name, code, status: "no_code", why: "no order code in the file name" };
    const o = byCode.get(code);
    if (!o) return { name: f.name, code, status: "no_order", why: `Order Tracker has no order ${code}` };
    const base = { name: f.name, code, orderName: o.orderName, storeCode: o.storeCode, pickup: o.isPickup };
    if (o.status === "CANCELLED") return { ...base, status: "cancelled", why: "the order is cancelled" };

    const office = o.isPickup ? null : ((o.routeOffice as Office | null) ?? defaultOffice(o.storeCode, o.shipState, cfg));
    const center = OFFICE_FOLDERS.includes(o.printCenter as OfficeFolder) ? (o.printCenter as OfficeFolder) : null; // a dispatcher's move
    const t = targetFolder({ storeCode: o.storeCode, isPickup: o.isPickup, displayShippingMethod: o.displayShippingMethod, tshirt: orderContents(o.lineItems).tshirt, office, center }, f.name);
    if (!t.path || !t.office) return { ...base, status: "cannot_place", why: t.why };
    const printed = o.sheets.filter((s) => s.printedAt && s.machine).sort((a, b) => (a.printedAt as Date).getTime() - (b.printedAt as Date).getTime());
    return {
      ...base, status: "ok", why: t.why, folder: t.path, office: t.office, type: t.type,
      engineOffice: o.routeOffice, rule: o.routeRule, manual: !!o.routeBy || !!center, dispatched: !!center,
      takenBy: [...new Set(o.sheets.map((s) => s.machine).filter((m): m is string => !!m))],
      printedMachine: printed[0]?.machine ?? null,
    };
  });
  return { mode: cfg.mode, distributor: cfg.distributor, files: out };
}

/**
 * What changed since `since` that the distributor has to act on for files it already
 * placed: an admin moved the order to another office, a dispatcher sent it to another
 * print center, or the order was cancelled.
 */
export async function routeChanges(since: Date): Promise<{ code: string; kind: "manual" | "dispatch" | "cancelled"; at: Date }[]> {
  const [manual, cancelled] = await Promise.all([
    prisma.routeEvent.findMany({ where: { mode: "LIVE", rule: { in: ["MANUAL", "DISPATCH"] }, at: { gt: since } }, select: { orderName: true, at: true, rule: true }, orderBy: { at: "asc" }, take: 500 }),
    prisma.order.findMany({ where: { status: "CANCELLED", updatedAt: { gt: since } }, select: { orderName: true, updatedAt: true }, orderBy: { updatedAt: "asc" }, take: 500 }),
  ]);
  return [
    // "dispatch": every waiting file of the order follows, wherever it lies in the tree (also one put there by hand)
    ...manual.map((e) => ({ code: norm(e.orderName), kind: e.rule === "DISPATCH" ? ("dispatch" as const) : ("manual" as const), at: e.at })),
    ...cancelled.map((o) => ({ code: norm(o.orderName), kind: "cancelled" as const, at: o.updatedAt })),
  ];
}
