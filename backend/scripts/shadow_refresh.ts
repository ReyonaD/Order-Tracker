// LOCAL ONLY — shadow mode on this computer instead of on the live system.
// Brings the local copy (database ot_routing) up to date and lets the routing engine decide
// for the shipping orders that arrived since the last run. Production is only READ:
//   1. orders of the last weeks (new ones, and where each was printed since)   ← production, read-only
//   2. the delivery state / ZIP of the new orders                              ← production, read-only
//   3. newly bought labels (ShipStation, Shopify) for the price table          ← read-only APIs
//   4. a shadow decision for every new shipping order, oldest first            → local database
//
//   PROD_DATABASE_URL=… npm run routing:refresh        full refresh
//   npm run routing:refresh                            without the URL: steps 3 and 4 only
//   npm run routing:refresh -- --from 2026-12-14       first order day to decide for
//   npm run routing:refresh -- --auto                  scheduled run: labels are read at the live system's pace
//                                                      (ShipStation every 10 min, Shopify every 3 h), not on every run
//
// A decision uses only the labels bought before the order and the orders before it, so it
// comes out the same whether this runs every hour or once a week. See it with
// `npm run routing:local`.
import "dotenv/config";
import { Prisma, PrismaClient } from "@prisma/client";
import { DateTime } from "luxon";
import { prisma } from "../src/db";
import { extractShipTo } from "../src/services/shopify";
import { syncLabels } from "../src/services/routingJobs";
import { getRoutingConfig, recordShadowDecision } from "../src/services/routingStore";

const LOCAL_DB = /@(localhost|127\.0\.0\.1):5544\/ot_routing(\?|$)/;
const WINDOW_DAYS = 35; // orders this young are re-read: where an order was printed is known only days later
// Columns that exist only in this working copy (routing, stage A1) — production does not have them.
const LOCAL_ONLY = new Set(["shipState", "shipZip", "shipCountry", "shipBiz", "shadowOffice", "shadowRule", "shadowSaving", "shadowAt", "routeOffice", "routeRule", "routeAt", "routeBy", "printCenter", "printCenterAt", "printCenterBy"]);

const arg = (name: string) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : undefined; };
const chunks = <T>(xs: T[], n: number) => Array.from({ length: Math.ceil(xs.length / n) }, (_, i) => xs.slice(i * n, i * n + n));

async function pullOrders(prodUrl: string, decideFrom: Date) {
  const url = prodUrl + (prodUrl.includes("?") ? "&" : "?") + "connection_limit=1";
  const prod = new PrismaClient({ datasources: { db: { url } } });
  try {
    // One connection, switched to read-only before anything else: a write would be refused by Postgres.
    await prod.$executeRawUnsafe("SET default_transaction_read_only = on");
    const ro = await prod.$queryRawUnsafe<{ transaction_read_only: string }[]>("SHOW transaction_read_only");
    if (ro[0]?.transaction_read_only !== "on") throw new Error("could not switch the production connection to read-only");

    const model = Prisma.dmmf.datamodel.models.find((m) => m.name === "Order");
    if (!model) throw new Error("Order model not found");
    const cols = model.fields.filter((f) => f.kind !== "object" && !LOCAL_ONLY.has(f.name));
    const select = Object.fromEntries(cols.map((f) => [f.name, true]));
    const jsonCols = cols.filter((f) => f.type === "Json").map((f) => f.name);

    const since = DateTime.now().minus({ days: WINDOW_DAYS }).toJSDate();
    const [theirs, ours] = await Promise.all([
      prod.order.findMany({ where: { orderDate: { gte: since } }, select: { id: true, updatedAt: true } }),
      prisma.order.findMany({ where: { orderDate: { gte: since } }, select: { id: true, updatedAt: true } }),
    ]);
    const have = new Map(ours.map((o) => [o.id, o.updatedAt.getTime()]));
    const changed = theirs.filter((o) => have.get(o.id) !== o.updatedAt.getTime()).map((o) => o.id);

    // a store added since the copy was made (orders point at it)
    const stores = await prod.store.findMany();
    const known = new Set((await prisma.store.findMany({ select: { id: true } })).map((s) => s.id));
    for (const s of stores) if (!known.has(s.id)) await prisma.store.create({ data: { ...s, webhookSecret: null } });

    let created = 0, updated = 0, failed = 0;
    for (const ids of chunks(changed, 300)) {
      const rows = (await prod.order.findMany({ where: { id: { in: ids } }, select })) as unknown as Record<string, unknown>[];
      for (const row of rows) {
        for (const c of jsonCols) if (row[c] === null) row[c] = Prisma.DbNull;
        const data = row as unknown as Prisma.OrderUncheckedCreateInput;
        try {
          await prisma.order.upsert({ where: { id: data.id as string }, create: data, update: data as Prisma.OrderUncheckedUpdateInput });
          if (have.has(data.id as string)) updated++; else created++;
        } catch (e) {
          if (++failed <= 3) console.warn(`  could not copy order ${row.orderName}: ${(e as Error).message.split("\n").pop()}`);
        }
      }
    }
    console.log(`orders: ${created} new, ${updated} changed${failed ? `, ${failed} could not be copied` : ""} (last ${WINDOW_DAYS} days checked: ${theirs.length})`);

    // Delivery address of the shipping orders still to be decided that have none yet — from
    // the stored creation webhooks (only those received since the oldest such order).
    const need = await prisma.order.findMany({
      where: { isPickup: false, shipZip: null, shipCountry: null, shadowAt: null, orderDate: { gte: decideFrom } },
      select: { id: true, shopifyOrderId: true, orderDate: true },
    });
    if (need.length) {
      const from = new Date(Math.min(...need.map((o) => o.orderDate.getTime())) - 86_400_000);
      const addr = await prod.$queryRaw<{ sid: string; province_code: string | null; zip: string | null; country_code: string | null; company: string | null }[]>`
        SELECT DISTINCT ON (payload->>'id') payload->>'id' AS sid,
               payload->'shipping_address'->>'province_code' AS province_code, payload->'shipping_address'->>'zip' AS zip,
               payload->'shipping_address'->>'country_code' AS country_code, payload->'shipping_address'->>'company' AS company
          FROM "WebhookEvent"
         WHERE kind = 'creation' AND "receivedAt" >= ${from}
           AND payload->'shipping_address' IS NOT NULL AND payload->>'shipping_address' <> 'null'
         ORDER BY payload->>'id', "receivedAt" DESC`;
      const bySid = new Map(addr.map((a) => [a.sid, a]));
      let filled = 0;
      for (const o of need) {
        const a = bySid.get(o.shopifyOrderId);
        if (!a) continue;
        await prisma.order.update({ where: { id: o.id }, data: extractShipTo({ shipping_address: a }) });
        filled++;
      }
      console.log(`delivery address: ${filled} of ${need.length} orders without one filled in`);
    }
  } finally {
    await prod.$disconnect();
  }
}

async function main() {
  if (!LOCAL_DB.test(process.env.DATABASE_URL || "")) throw new Error("DATABASE_URL is not the local routing copy (localhost:5544/ot_routing) — refusing to run");
  const prodUrl = process.env.PROD_DATABASE_URL;
  if (prodUrl && LOCAL_DB.test(prodUrl)) throw new Error("PROD_DATABASE_URL points at the local copy");
  const first = await prisma.routeEvent.findFirst({ where: { mode: "SHADOW" }, orderBy: { orderDate: "asc" }, select: { orderDate: true } });
  const from = arg("from") ? DateTime.fromISO(arg("from") as string, { zone: "America/Chicago" }).toJSDate() : first?.orderDate ?? DateTime.now().minus({ days: 14 }).toJSDate();
  if (prodUrl) await pullOrders(prodUrl, from);
  else console.log("orders: PROD_DATABASE_URL not given — no new orders read, working with what is here");

  const sync = await syncLabels(!process.argv.includes("--auto"));
  console.log(`labels: ${Object.entries(sync.counts ?? {}).map(([k, n]) => `${k} ${n}`).join(", ") || "nothing read"}`);
  for (const [k, v] of Object.entries(sync.errors ?? {})) console.warn(`  could not read ${k}: ${v}`);

  if ((await getRoutingConfig(0)).mode === "OFF") {
    console.log("decisions: routing is Off in the local settings — nothing decided (switch it to Shadow in Admin › Routing)");
    return;
  }
  const todo = await prisma.order.findMany({ where: { isPickup: false, shadowAt: null, orderDate: { gte: from } }, select: { id: true }, orderBy: { orderDate: "asc" } });
  let decided = 0, moved = 0;
  for (const o of todo) {
    const d = await recordShadowDecision(o.id);
    if (d) { decided++; if (d.office !== d.defaultOffice) moved++; }
  }
  const total = await prisma.routeEvent.count({ where: { mode: "SHADOW" } });
  console.log(`decisions: ${decided} new (${moved} would change office); ${total} in the shadow log since ${DateTime.fromJSDate(from).setZone("America/Chicago").toISODate()}`);
}
main().catch((e) => { console.error((e as Error).message); process.exitCode = 1; }).finally(() => prisma.$disconnect());
