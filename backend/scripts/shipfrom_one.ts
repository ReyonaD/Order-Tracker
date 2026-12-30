// LOCAL ONLY — the stage E1 gate: ONE test order in the real ShipStation account.
//   npx ts-node --transpile-only scripts/shipfrom_one.ts <orderNumber> <STORE> look
//   ... <orderNumber> <STORE> write <DETROIT|NASHVILLE|locationId>    (the only command that changes the order)
//   ... <orderNumber> <STORE> check                                   (compare with the copy saved before the write)
//   ... <orderNumber> <STORE> refresh | refresh-status                (ask ShipStation to fetch that ONE store's orders)
//   ... <orderNumber> <STORE> recent [minutes=180]                    (numbers ShipStation imported for that store lately)
// "look", "check" and "refresh-status" only read. "write" uses the writer's own functions
// (pickOrder, planWrite, unexpectedChanges), so what is tested here is what would run live.
// Copies of the order before / after go to SHIPFROM_ONE_DIR (outside the repository).
import "dotenv/config";
import fs from "fs";
import { DateTime } from "luxon";
import path from "path";
import { ssStoreCodeOfName } from "../src/services/labelPrices";
import { SsOrder, detectWarehouses, diffPaths, pickOrder, planWrite, ssAccount, unexpectedChanges } from "../src/services/shipFrom";
import { ssCall, ssIsStandIn } from "../src/services/ssClient";

const DIR = process.env.SHIPFROM_ONE_DIR || "";
const stamp = () => new Date().toISOString().replace(/[:.]/g, "-");
const save = (name: string, v: unknown) => { const f = path.join(DIR, name); fs.writeFileSync(f, JSON.stringify(v, null, 2), { mode: 0o600 }); return f; };

async function main() {
  const [num, store, cmd, arg] = process.argv.slice(2);
  if (!num || !store || !["look", "write", "check", "refresh", "refresh-status", "recent"].includes(cmd)) throw new Error("usage: shipfrom_one.ts <orderNumber> <STORE> look|write <office>|check|refresh|refresh-status");
  if (ssIsStandIn()) throw new Error("SS_API_BASE is set: this script is for the real account");
  if (!DIR || !fs.existsSync(DIR)) throw new Error("set SHIPFROM_ONE_DIR to an existing folder outside the repository");
  const bare = num.replace(/^#/, "").toUpperCase();
  const acc = await ssAccount();
  const offices = detectWarehouses(acc.warehouses);
  const name = (id: number | null) => (id == null ? "no ship-from" : acc.warehouses.find((w) => w.warehouseId === id)?.warehouseName.trim() ?? `location ${id}`);
  const stores = acc.stores.filter((s) => ssStoreCodeOfName(s.storeName) === store.toUpperCase());
  console.log(`store ${store}: ${stores.map((s) => `${s.storeName} (${s.storeId})`).join(", ") || "NOT FOUND in ShipStation"}`);
  if (!stores.length) return;

  if (cmd === "refresh") {
    for (const s of stores) console.log(`refresh ${s.storeName}:`, JSON.stringify(await ssCall<unknown>("POST", "/stores/refreshstore", { storeId: s.storeId })));
    return;
  }
  if (cmd === "refresh-status") {
    for (const s of stores) console.log(`${s.storeName}:`, JSON.stringify(await ssCall<unknown>("GET", `/stores/getrefreshstatus?storeId=${s.storeId}`)));
    return;
  }

  if (cmd === "recent") {
    const mins = Number(arg) || 180;
    const since = DateTime.now().minus({ minutes: mins }).setZone("America/Los_Angeles").toFormat("yyyy-MM-dd HH:mm:ss");
    for (const s of stores) {
      const d = await ssCall<{ orders: (SsOrder & Record<string, any>)[]; total: number }>("GET", `/orders?storeId=${s.storeId}&createDateStart=${encodeURIComponent(since)}&sortBy=CreateDate&sortDir=DESC&pageSize=200`);
      console.log(`${s.storeName}: ${d.total} order(s) imported in the last ${mins} min`);
      for (const o of d.orders ?? []) console.log(`  ${o.orderNumber}  imported ${o.createDate}  ordered ${o.orderDate}  ${o.orderStatus}  "${o.requestedShippingService ?? ""}"  tags ${JSON.stringify(o.tagIds ?? null)}`);
    }
    return;
  }

  const found = await ssCall<{ orders: SsOrder[] }>("GET", `/orders?orderNumber=${encodeURIComponent(bare)}&pageSize=100`);
  const picked = pickOrder(found.orders ?? [], "#" + bare, stores.map((s) => s.storeId));
  if (picked.kind === "none") { console.log(`#${bare}: not in ShipStation yet (the search returned ${found.orders?.length ?? 0})`); return; }
  if (picked.kind === "many") { console.log(`#${bare}: ${picked.n} ShipStation orders have this number — not touching it`); return; }
  const o = picked.order as SsOrder & Record<string, any>;
  const cur = o.advancedOptions?.warehouseId ?? null;
  console.log(`#${bare}: ShipStation order ${o.orderId}, status ${o.orderStatus}, created ${o.createDate}, modified ${o.modifyDate}`);
  console.log(`  ship-from now: ${name(cur)} (${cur}); ship to ${o.shipTo?.state ?? "?"} ${String(o.shipTo?.postalCode ?? "").slice(0, 5)}; service asked "${o.requestedShippingService ?? ""}"; carrier ${o.carrierCode ?? "-"} / ${o.serviceCode ?? "-"}; ${o.items?.length ?? 0} item line(s); tags ${JSON.stringify(o.tagIds ?? null)}`);

  if (cmd === "look") {
    for (const [office, id] of Object.entries(offices)) {
      if (id == null) { console.log(`  → ${office}: no location detected`); continue; }
      const p = planWrite(o, id, name);
      console.log(`  → ${office}: ${p.action === "write" ? `would write; body differs from the order as read in: ${diffPaths(o, p.body).join(", ")}` : `${p.state}: ${p.note}`}`);
    }
    return;
  }

  const beforeFile = path.join(DIR, `${bare}-before.json`);
  if (cmd === "check") {
    if (!fs.existsSync(beforeFile)) throw new Error("no saved copy from before the write");
    const before = JSON.parse(fs.readFileSync(beforeFile, "utf8")) as SsOrder;
    const all = diffPaths(before, o);
    console.log(`  compared with the copy from before the write: ${all.length ? all.join(", ") : "identical"}`);
    console.log(`  other than the ship-from and ShipStation's own time stamps: ${unexpectedChanges(before, o).join(", ") || "nothing"}`);
    console.log(`  saved: ${save(`${bare}-check-${stamp()}.json`, o)}`);
    return;
  }

  // write
  const target = /^\d+$/.test(arg || "") ? Number(arg) : offices[(arg || "").toUpperCase() as keyof typeof offices];
  if (!target || !acc.warehouses.some((w) => w.warehouseId === target)) throw new Error(`unknown ship-from "${arg}"`);
  const plan = planWrite(o, target, name);
  if (plan.action !== "write") { console.log(`  nothing to write — ${plan.state}: ${plan.note}`); return; }
  const diff = diffPaths(o, plan.body);
  if (diff.join() !== "advancedOptions.warehouseId") throw new Error(`the body differs in more than the ship-from: ${diff.join(", ")}`);
  if (!fs.existsSync(beforeFile)) console.log(`  saved the order as it was: ${save(`${bare}-before.json`, o)}`);
  console.log(`  writing: ${name(plan.from)} → ${name(target)}`);
  const answer = await ssCall<unknown>("POST", "/orders/createorder", plan.body);
  save(`${bare}-answer-${stamp()}.json`, answer);
  const after = await ssCall<SsOrder>("GET", `/orders/${o.orderId}`);
  console.log(`  saved the order after the write: ${save(`${bare}-after-${stamp()}.json`, after)}`);
  const took = (after.advancedOptions?.warehouseId ?? null) === target;
  console.log(`  ship-from after the write: ${name(after.advancedOptions?.warehouseId ?? null)} — ${took ? "taken" : "NOT TAKEN"}`);
  console.log(`  everything that differs from before: ${diffPaths(o, after).join(", ") || "nothing"}`);
  console.log(`  other than the ship-from and ShipStation's own time stamps: ${unexpectedChanges(o, after).join(", ") || "nothing"}`);
}
main().catch((e) => { console.error("FAILED:", e?.message ?? e); process.exit(1); });
