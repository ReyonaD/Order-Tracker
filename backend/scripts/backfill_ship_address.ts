// One-off: fill Order.shipState / shipZip / shipCountry / shipBiz from the stored creation webhooks.
// New orders get them in handleOrderCreation; this covers the ones created before.
//   npx ts-node --transpile-only scripts/backfill_ship_address.ts
import { prisma } from "../src/db";

async function main() {
  const n = await prisma.$executeRaw`
    UPDATE "Order" o
       SET "shipState"   = NULLIF(upper(e.payload->'shipping_address'->>'province_code'), ''),
           "shipZip"     = substring(e.payload->'shipping_address'->>'zip' from '[0-9]{5}'),
           "shipCountry" = NULLIF(upper(e.payload->'shipping_address'->>'country_code'), ''),
           "shipBiz"     = coalesce(trim(e.payload->'shipping_address'->>'company'), '') <> ''
      FROM (SELECT DISTINCT ON (payload->>'id') payload FROM "WebhookEvent"
             WHERE kind = 'creation' ORDER BY payload->>'id', "receivedAt" DESC) e
     WHERE e.payload->>'id' = o."shopifyOrderId" AND o."shipZip" IS NULL
       AND e.payload->'shipping_address' IS NOT NULL AND e.payload->>'shipping_address' <> 'null'`;
  console.log(`orders updated: ${n}`);
  const rows = await prisma.$queryRaw<{ pickup: boolean; total: bigint; with_zip: bigint }[]>`
    SELECT "isPickup" AS pickup, count(*) AS total, count("shipZip") AS with_zip FROM "Order" GROUP BY 1 ORDER BY 1`;
  for (const r of rows) console.log(`pickup=${r.pickup}: ${r.with_zip} of ${r.total} have a ZIP`);
}
main().finally(() => prisma.$disconnect());
