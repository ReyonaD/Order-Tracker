// LOCAL ONLY, READ-ONLY — what would the ship-from writer do today?
//   npx ts-node --transpile-only scripts/shipfrom_dry.ts [orders=60] [days=4]
// Takes the newest shipping orders of the local copy that the engine (shadow) would have
// sent to Detroit / Nashville, looks each one up in the real ShipStation account with GET
// calls only, and reports what the writer would find and change. Writes nothing anywhere.
import "dotenv/config";
import { prisma } from "../src/db";
import { ssStoreCodeOfName } from "../src/services/labelPrices";
import { DEFAULT_ROUTING } from "../src/services/routing";
import { SsOrder, detectWarehouses, diffPaths, pickOrder, planWrite, ssAccount } from "../src/services/shipFrom";
import { ssCall, ssIsStandIn } from "../src/services/ssClient";

async function main() {
  if (!/@(localhost|127\.0\.0\.1):5544\/ot_routing(\?|$)/.test(process.env.DATABASE_URL || "")) throw new Error("backend/.env does not point at the local copy");
  if (ssIsStandIn()) throw new Error("SS_API_BASE is set: this script reads the real account");
  const take = Number(process.argv[2]) || 60, days = Number(process.argv[3]) || 4;
  const acc = await ssAccount();
  const want = detectWarehouses(acc.warehouses);
  const name = (id: number | null) => (id == null ? "no ship-from" : acc.warehouses.find((w) => w.warehouseId === id)?.warehouseName.trim() ?? `location ${id}`);
  console.log(`ship-from locations found by ZIP: Detroit = ${name(want.DETROIT)} (${want.DETROIT}), Nashville = ${name(want.NASHVILLE)} (${want.NASHVILLE})`);
  const orders = await prisma.order.findMany({
    where: { isPickup: false, status: { not: "CANCELLED" }, shadowOffice: { in: ["DETROIT", "NASHVILLE"] }, orderDate: { gte: new Date(Date.now() - days * 86_400_000) } },
    select: { orderName: true, storeCode: true, shadowOffice: true, orderDate: true, status: true },
    orderBy: { orderDate: "desc" }, take,
  });
  console.log(`${orders.length} shipping orders of the last ${days} days that the engine would send to Detroit / Nashville (newest first)\n`);
  const tally: Record<string, number> = {};
  const changes: Record<string, number> = {};
  const add = (t: Record<string, number>, k: string) => { t[k] = (t[k] ?? 0) + 1; };
  let oneFieldOnly = 0, writes = 0;
  const lines: string[] = [];
  for (const o of orders) {
    const storeIds = acc.stores.filter((s) => ssStoreCodeOfName(s.storeName) === o.storeCode).map((s) => s.storeId);
    const found = await ssCall<{ orders: SsOrder[] }>("GET", `/orders?orderNumber=${encodeURIComponent(o.orderName.replace(/^#/, ""))}&pageSize=100`);
    const picked = pickOrder(found.orders ?? [], o.orderName, storeIds);
    const office = o.shadowOffice as "DETROIT" | "NASHVILLE";
    let what: string;
    if (picked.kind === "none") what = `NOT FOUND (search returned ${found.orders?.length ?? 0})`;
    else if (picked.kind === "many") what = `SEVERAL (${picked.n})`;
    else {
      const p = planWrite(picked.order, want[office] ?? DEFAULT_ROUTING.shipFrom.warehouses[office] ?? -1, name);
      if (p.action === "write") {
        writes++;
        const d = diffPaths(picked.order, p.body);
        if (d.length === 1 && d[0] === "advancedOptions.warehouseId") oneFieldOnly++;
        what = `WOULD WRITE ${name(p.from)} → ${name(want[office])}`;
        add(changes, `${name(p.from)} → ${name(want[office])}`);
      } else what = `${p.state}: ${p.note}`;
    }
    add(tally, what.replace(/ \(search returned \d+\)/, "").replace(/→.*$/, "").replace(/label (already )?bought from .*$/, "label bought").trim());
    lines.push(`${o.orderName.padEnd(11)} ${o.storeCode.padEnd(10)} → ${office.padEnd(9)} OT ${o.status.padEnd(9)} ${Math.round((Date.now() - o.orderDate.getTime()) / 3600_000)} h old   ${what}`);
    await new Promise((r) => setTimeout(r, 1600)); // 40 requests a minute is the account's limit; the live label reader shares it
  }
  console.log(lines.join("\n"));
  console.log("\nSUMMARY"); for (const [k, v] of Object.entries(tally).sort((a, b) => b[1] - a[1])) console.log(`  ${String(v).padStart(3)}  ${k}`);
  console.log("\nCHANGES THAT WOULD BE WRITTEN"); for (const [k, v] of Object.entries(changes).sort((a, b) => b[1] - a[1])) console.log(`  ${String(v).padStart(3)}  ${k}`);
  console.log(`\n${writes} writes planned; in ${oneFieldOnly} of them the body differs from the order as read in exactly one field (advancedOptions.warehouseId)`);
}
main().catch((e) => { console.error((e as Error).message); process.exit(1); }).finally(() => prisma.$disconnect());
