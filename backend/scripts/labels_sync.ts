// Fill / refresh LabelPrice from ShipStation and Shopify (read-only on both).
//   npx ts-node --transpile-only scripts/labels_sync.ts [days=90]
import "dotenv/config";
import { DateTime } from "luxon";
import { prisma } from "../src/db";
import { shopifyLabelStores, syncShipStationLabels, syncShopifyLabels } from "../src/services/labelPrices";

async function main() {
  const days = Number(process.argv[2] || 90);
  const since = DateTime.now().minus({ days });
  console.log(`since ${since.toISODate()} → ${process.env.DATABASE_URL?.replace(/:[^:@/]+@/, ":<pw>@")}`);
  console.log("shipstation:", await syncShipStationLabels(since));
  for (const s of shopifyLabelStores()) console.log(`shopify ${s}:`, await syncShopifyLabels(s, since));
  const g = await prisma.labelPrice.groupBy({ by: ["source", "office", "service"], _count: true, where: { voided: false } });
  for (const r of g.sort((a, b) => b._count - a._count)) console.log(`  ${r.source} ${r.office} ${r.service}: ${r._count}`);
}
main().catch((e) => { console.error(e); process.exitCode = 1; }).finally(() => prisma.$disconnect());
