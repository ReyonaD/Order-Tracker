// LOCAL ONLY — the file distributor in shadow (plan §3.2, stage A1): for every print file
// of the shadow period, where did the designer put it and where would the system put it?
// No file is touched; Dropbox is only listed, through DTF Monitor's read-only list call.
//   npm run routing:files                          walk the Dropbox tree now (a few minutes)
//   npm run routing:files -- --save /path/tree.json   …and keep the walk (file names hold customer names: keep it outside the repo)
//   npm run routing:files -- --tree /path/tree.json   use a saved walk
import "dotenv/config";
import fs from "fs";
import { prisma } from "../src/db";
import { defaultOffice, orderContents } from "../src/services/routing";
import { getRoutingConfig } from "../src/services/routingStore";
import { OfficeFolder, fileType, targetFolder } from "../src/services/routeFolder";
import type { Office } from "../src/services/labelPrices";

const BASE = (process.env.DTF_MONITOR_URL || "https://dtfproductionstatus.com").replace(/\/$/, "");
const arg = (name: string) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : undefined; };
interface TreeFile { folder: string; name: string; modified?: string | null }

async function list(path: string): Promise<{ name: string; type: string; path: string; modified?: string }[]> {
  for (let attempt = 1; ; attempt++) {
    try {
      const r = await fetch(`${BASE}/api/dropbox/list?path=${encodeURIComponent(path)}`, { headers: { "User-Agent": "Mozilla/5.0 (routing shadow, read-only)" }, signal: AbortSignal.timeout(120_000) });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return ((await r.json()) as { entries?: never[] }).entries ?? [];
    } catch (e) {
      if (attempt >= 3) { console.warn(`  could not list ${path}: ${(e as Error).message}`); return []; }
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
}
/** One folder at a time, so the live server never has more than one of these calls running. */
async function walk(): Promise<TreeFile[]> {
  const out: TreeFile[] = [];
  const visit = async (path: string, depth: number) => {
    const entries = await list(path);
    for (const e of entries) if (e.type !== "folder") out.push({ folder: path, name: e.name, modified: e.modified });
    if (depth < 3) for (const e of entries) if (e.type === "folder") await visit(e.path, depth + 1);
  };
  for (const root of ["/PRODUCTION/1-DTF", "/PRODUCTION/2-UV"]) { await visit(root, 0); console.log(`  ${root}: ${out.length} files so far`); }
  return out;
}

// Today's hand-made folders → office and type (the same reading as plan §2.7).
const TOP: Record<string, OfficeFolder> = {
  "DTF SHIPPING": "Dallas", "DALLAS DTF PICKUP": "Dallas", "CHEETAH SHIPPING": "Cheetah", "CHEETAH LOCAL PICK UP": "Cheetah",
  "DETROIT DTF PICASSO": "Detroit", "MUSIC CITY DTF": "Nashville", "HOUSTON DTF PROMO": "Houston", "MESQUITE DTF PROMO": "Mesquite",
  "GLITTER DTF": "Dallas", "GLOW IN THE DARK DTF": "Dallas", "9 COLOR PRINT": "Dallas",
};
function designerChoice(folder: string): { office: OfficeFolder | "?"; type: string; top: string } {
  const parts = folder.split("/").slice(2).map((x) => x.toUpperCase());
  const top = parts[1] ?? "", sub = parts[2] ?? "";
  if (parts[0] === "2-UV") return { office: top.startsWith("CHEETAH") ? "Cheetah" : top.startsWith("DETROIT") ? "Detroit" : top.startsWith("MUSIC") || top.startsWith("NASHVILLE") ? "Nashville" : "Dallas", type: "UV", top: `2-UV/${top}` };
  const type = sub.startsWith("UV") ? "UV" : (top + sub).includes("GLITTER") ? "GLITTER" : (top + sub).includes("GLOW") ? "GLOW" : "DTF";
  return { office: TOP[top] ?? "?", type, top };
}
const CODE = /([A-Za-z]{1,4}\d+)\s*\(\s*\d+\s*[xX]?\s*\)/;
const count = <K>(m: Map<K, number>, k: K) => m.set(k, (m.get(k) ?? 0) + 1);
const table = (m: Map<string, number>, indent = "  ") => [...m].sort((a, b) => b[1] - a[1]).map(([k, n]) => `${indent}${String(n).padStart(5)}  ${k}`).join("\n");

async function main() {
  if (!/@(localhost|127\.0\.0\.1):5544\/ot_routing(\?|$)/.test(process.env.DATABASE_URL || "")) throw new Error("DATABASE_URL is not the local routing copy — refusing to run");
  const first = await prisma.routeEvent.findFirst({ where: { mode: "SHADOW" }, orderBy: { orderDate: "asc" }, select: { orderDate: true } });
  if (!first) throw new Error("no shadow decisions yet — run `npm run routing:refresh` first");
  const cfg = await getRoutingConfig(0);
  const orders = await prisma.order.findMany({
    where: { orderDate: { gte: first.orderDate } },
    select: { orderName: true, storeCode: true, isPickup: true, displayShippingMethod: true, lineItems: true, shipState: true, shadowOffice: true, shadowRule: true },
  });
  const byCode = new Map(orders.map((o) => [o.orderName.replace("#", "").toUpperCase(), o]));
  const everyCode = new Set((await prisma.order.findMany({ select: { orderName: true } })).map((o) => o.orderName.replace("#", "").toUpperCase()));

  let tree: TreeFile[];
  if (arg("tree")) tree = JSON.parse(fs.readFileSync(arg("tree") as string, "utf8"));
  else { console.log(`listing the Dropbox tree through ${BASE} (read-only)…`); tree = await walk(); }
  if (arg("save")) fs.writeFileSync(arg("save") as string, JSON.stringify(tree));
  const since = first.orderDate.toISOString();
  console.log(`files in the tree: ${tree.length}; orders since ${since.slice(0, 10)}: ${orders.length}\n`);

  const cat = new Map<string, number>(), ship = new Map<string, number>(), pick = new Map<string, number>();
  const types = new Map<string, number>(), cannot = new Map<string, number>(), unknownTop = new Map<string, number>(), examples = new Map<string, string[]>();
  const away = new Map<string, number>();
  let matched = 0, noCode = 0, noOrder = 0, older = 0;
  const note = (k: string, code: string) => { const e = examples.get(k) ?? []; if (e.length < 6 && !e.includes(code)) e.push(code); examples.set(k, e); };
  for (const f of tree) {
    const m = CODE.exec(f.name);
    const recent = (f.modified ?? "") >= since;
    if (!m) { if (recent) noCode++; continue; }
    const code = m[1].toUpperCase();
    const o = byCode.get(code);
    if (!o) { if (recent) { if (everyCode.has(code)) older++; else { noOrder++; note("code that Order Tracker does not know", code); } } continue; }
    matched++;
    const home = defaultOffice(o.storeCode, o.shipState, cfg);
    const office = o.isPickup ? null : ((o.shadowOffice as Office | null) ?? home);
    const sys = targetFolder({ storeCode: o.storeCode, isPickup: o.isPickup, displayShippingMethod: o.displayShippingMethod, tshirt: orderContents(o.lineItems).tshirt, office }, f.name);
    const des = designerChoice(f.folder);
    if (des.office === "?") { count(unknownTop, des.top); continue; }

    const nameType = fileType(f.name) ?? "DTF";
    count(types, `folder ${des.type.padEnd(7)} name ${nameType}`);
    if (!sys.office) { count(cat, "cannot be placed"); count(cannot, sys.why); note("cannot be placed", code); continue; }
    count(o.isPickup ? pick : ship, `${des.office.padEnd(9)} → ${sys.office}`);
    let k: string;
    if (des.office === sys.office) k = "same office as the designer chose";
    else if (o.isPickup) k = sys.why.startsWith("garment") ? "pickup, garment rule sends it to Dallas" : "pickup: table differs from the designer";
    else if (sys.why.startsWith("garment")) k = "shipping, garment rule";
    else if (o.shadowOffice && o.shadowOffice !== home) k = "shipping: the engine sends the order to a cheaper office";
    else k = "shipping: designer put it away from the store's own office, the engine keeps it there";
    count(cat, k);
    if (k.startsWith("shipping: designer")) count(away, `${o.storeCode.padEnd(10)} in ${des.office.padEnd(9)} (own office: ${sys.office})  ${o.displayShippingMethod ?? ""}`.slice(0, 110));
    if (k.startsWith("pickup: table")) note(k, `${code} (${o.storeCode} "${o.displayShippingMethod}": designer ${des.office}, table ${sys.office})`);
  }

  console.log(`files that belong to these orders: ${matched}`);
  console.log(table(cat));
  console.log(`\nfiles changed since ${since.slice(0, 10)}: ${noCode} without an order code, ${noOrder} with a code Order Tracker does not know, ${older} of older orders (not compared)`);
  console.log(`\nshipping files the designer put away from the store's own office (store, folder, shipping method):\n${table(new Map([...away].sort((a, b) => b[1] - a[1]).slice(0, 18)))}`);
  console.log(`\nshipping files, designer's office → system's office:\n${table(ship)}`);
  console.log(`\npickup files, designer's office → system's office:\n${table(pick)}`);
  console.log(`\ntype folder today vs type read from the file name:\n${table(types)}`);
  if (cannot.size) console.log(`\ncannot be placed, why:\n${table(cannot)}`);
  for (const [k, e] of examples) console.log(`\ne.g. ${k}: ${e.join("; ")}`);
  if (unknownTop.size) console.log(`\nfolders this script does not know (not compared):\n${table(unknownTop)}`);
}
main().catch((e) => { console.error((e as Error).message); process.exitCode = 1; }).finally(() => prisma.$disconnect());
