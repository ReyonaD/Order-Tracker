// Simulator: replay past shipping orders through the routing engine, exactly as the live
// hook would have decided them at the time (prices from labels bought BEFORE each order,
// quotas filling up through the day). Read-only unless --write, which stores the run as
// RouteEvent rows with mode SIM.
//   npx ts-node --transpile-only scripts/route_sim.ts --from 2026-11-30 --to 2026-12-28
//     [--min-saving 0.5] [--cap-dtf-detroit 8000] [--cap-uv-detroit 500] [--cap-dtf-nashville …]
//     [--no-nashville] [--no-detroit] [--days] [--write]
import "dotenv/config";
import { DateTime } from "luxon";
import { prisma } from "../src/db";
import { PriceTable, loadLabelRows } from "../src/services/priceTable";
import { Decision, RoutedOffice, decide } from "../src/services/routing";
import { buildReport } from "../src/services/routingReport";
import { eventData, getRoutingConfig } from "../src/services/routingStore";

const arg = (name: string) => { const i = process.argv.indexOf(`--${name}`); return i === -1 ? undefined : process.argv[i + 1]; };
const flag = (name: string) => process.argv.includes(`--${name}`);
const num = (name: string) => (arg(name) == null ? undefined : Number(arg(name)));
const money = (n: number) => `$${n.toFixed(2)}`;
const pct = (a: number, b: number) => (b ? `${Math.round((100 * a) / b)}%` : "-");
const quant = (xs: number[], p: number) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.min(s.length - 1, Math.floor(p * s.length))] : 0; };

async function main() {
  const tz = "America/Chicago";
  const to = arg("to") ? DateTime.fromISO(arg("to") as string, { zone: tz }).endOf("day") : DateTime.now().setZone(tz);
  const from = arg("from") ? DateTime.fromISO(arg("from") as string, { zone: tz }).startOf("day") : to.minus({ days: 28 }).startOf("day");
  const cfg = { ...(await getRoutingConfig()), mode: "SHADOW" as const };
  if (num("min-saving") != null) cfg.minSaving = num("min-saving") as number;
  for (const o of ["DETROIT", "NASHVILLE"] as RoutedOffice[]) {
    const k = o.toLowerCase();
    cfg.offices[o] = { ...cfg.offices[o] };
    if (num(`cap-dtf-${k}`) != null) cfg.offices[o].capDtf = num(`cap-dtf-${k}`) as number;
    if (num(`cap-uv-${k}`) != null) cfg.offices[o].capUv = num(`cap-uv-${k}`) as number;
    if (flag(`no-${k}`)) cfg.offices[o].enabled = false;
  }
  const days = Math.ceil(to.diff(from, "days").days);
  console.log(`simulating ${from.toISODate()} … ${to.toISODate()} (${days} days) on ${process.env.DATABASE_URL?.replace(/:[^:@/]+@/, ":<pw>@")}`);
  console.log(`threshold ${money(cfg.minSaving)} | Detroit cap DTF ${cfg.offices.DETROIT.capDtf ?? "none"} UV ${cfg.offices.DETROIT.capUv ?? "none"} | Nashville cap DTF ${cfg.offices.NASHVILLE.capDtf ?? "none"} UV ${cfg.offices.NASHVILLE.capUv ?? "none"}`);

  const table = new PriceTable(await loadLabelRows(Math.ceil(DateTime.now().diff(from, "days").days) + 125));
  const orders = await prisma.order.findMany({
    where: { isPickup: false, status: { not: "CANCELLED" }, orderDate: { gte: from.toJSDate(), lte: to.toJSDate() } },
    orderBy: { orderDate: "asc" },
    select: {
      id: true, orderName: true, storeCode: true, isPickup: true, orderDate: true, shippingMethod: true,
      shipState: true, shipZip: true, shipCountry: true, shipBiz: true, lineItems: true,
    },
  });
  const used = new Map<string, { dtf: number; uv: number }>();
  const out: { o: (typeof orders)[number]; d: Decision }[] = [];
  for (const o of orders) {
    const d = decide(o, cfg, {
      price: (q) => table.estimate(q, o.orderDate.getTime()),
      usage: (office, day) => used.get(`${office}|${day}`) ?? { dtf: 0, uv: 0 },
    });
    if (d.prodDay && d.office !== "TEXAS") {
      const k = `${d.office}|${d.prodDay}`;
      const u = used.get(k) ?? { dtf: 0, uv: 0 };
      used.set(k, { dtf: u.dtf + d.dtfInches, uv: u.uv + d.uvInches });
    }
    out.push({ o, d });
  }

  const events = out.map(({ o, d }) => ({ ...eventData(o, d, "SIM"), detail: { reason: d.reason, ...d.detail } }));
  const r = await buildReport(events, table, days);

  console.log(`\nshipping orders: ${r.orders}`);
  for (const x of r.rules) console.log(`  ${String(x.n).padStart(5)}  ${x.rule.padEnd(4)} ${x.moved ? "MOVED " : "stays "} ${x.reason}`);

  console.log("\nflows (default office → decided office):");
  for (const f of r.flows) {
    const isMove = f.from !== f.to;
    console.log(`  ${`${f.from} → ${f.to}`.padEnd(22)} ${String(f.n).padStart(5)} orders ${String(f.inches).padStart(8)} in` + (isMove ? `  saving ${money(f.saving).padStart(9)}  ${Object.entries(f.byService).map(([s, v]) => `${s} ${v.n}/${money(v.saving)}`).join(", ")}${f.unpriced ? `  (+${f.unpriced} by state list, not priced)` : ""}` : ""));
  }
  console.log(`  moved ${r.moved} of ${r.orders} orders; estimated saving vs the default offices ${money(r.saving)} in ${days} days = ${money(r.savingPer28)} per 28 days`);
  console.log(`  vs where each order REALLY shipped / was printed: ${r.vsToday.orders} orders would leave from another office, saving ${money(r.vsToday.saving)} = ${money(r.vsToday.savingPer28)} per 28 days`);

  console.log("\ndaily inches assigned by the engine (shipping orders, incl. the office's own):");
  for (const [office, l] of Object.entries(r.load)) {
    const dtf = l.days.map((x) => x.dtf), uvs = l.days.map((x) => x.uv);
    console.log(`  ${office.padEnd(9)} DTF min ${Math.min(...dtf)} / median ${quant(dtf, 0.5)} / p90 ${quant(dtf, 0.9)} / max ${Math.max(...dtf)} | UV median ${quant(uvs, 0.5)} / max ${Math.max(...uvs)} | ${l.days.length} production days | Sunday orders (no quota): ${l.sundayInches} in total`);
    if (flag("days")) console.log("    " + l.days.map((x) => `${x.day.slice(5)}: ${x.dtf}`).join("  "));
  }

  console.log("\nprice table vs paid (orders with one label, priced at the label's declared weight, for the office that shipped it):");
  for (const a of r.accuracy) {
    console.log(`  ${`${a.office} ${a.service}`.padEnd(18)} n=${String(a.n).padStart(4)} priced ${pct(a.priced, a.n).padStart(4)} | within $0.50 ${pct(a.within50, a.priced)}, $1 ${pct(a.within100, a.priced)}, $3 ${pct(a.within300, a.priced)} | estimated ${money(a.estimated)} vs paid ${money(a.paid)} (${a.paid ? (((a.estimated - a.paid) / a.paid) * 100).toFixed(1) : "-"}%)`);
  }
  const w = r.weightTiers;
  console.log(`  declared weight vs weight from print length: same tier ${pct(w.same, w.n)}, declared lighter ${pct(w.lighter, w.n)}, declared heavier ${pct(w.heavier, w.n)} (n=${w.n})`);

  console.log("\nwhere it really shipped / was printed → decided office:");
  for (const x of r.printed) console.log(`  ${`${x.printed} → ${x.decided}`.padEnd(22)} ${x.n}`);

  if (flag("write")) {
    const runId = `sim-${DateTime.now().toFormat("yyyyLLdd-HHmmss")}`;
    for (let i = 0; i < out.length; i += 500) {
      await prisma.routeEvent.createMany({ data: out.slice(i, i + 500).map(({ o, d }) => eventData(o, d, "SIM", runId)) });
    }
    console.log(`\nwritten as RouteEvent mode SIM, runId ${runId}`);
  }
}
main().catch((e) => { console.error(e); process.exitCode = 1; }).finally(() => prisma.$disconnect());
