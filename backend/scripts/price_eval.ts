// How well does the price table predict a label that it has not seen yet? Walk forward:
// every label of the last N days is estimated from the labels bought before its day.
//   npx ts-node --transpile-only scripts/price_eval.ts [days=28]
import "dotenv/config";
import { prisma } from "../src/db";
import { LabelRow, PriceTable, loadLabelRows } from "../src/services/priceTable";

const DAY = 86_400_000;
const ZIP = process.argv[3] !== "nozip";
const pct = (a: number, b: number) => (b ? `${Math.round((100 * a) / b)}%` : "-");
const med = (xs: number[]) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[s.length >> 1] : NaN; };

async function main() {
  const days = Number(process.argv[2] || 28);
  const rows = await loadLabelRows(days + 125);
  const table = new PriceTable(rows);
  const from = Date.now() - days * DAY;
  type Agg = { n: number; hit: number; abs: number[]; signed: number; paid: number; levels: Record<string, number> };
  const agg = new Map<string, Agg>();
  const est = (r: LabelRow) => {
    // estimate() computes the zone itself; here the label's own zone/tier are known, so ask the cell directly
    const asOf = Math.floor(r.t / DAY) * DAY;
    const cell = table.estimateCell(r, asOf);
    return ZIP ? table.withZip(cell, r.zip, r.service, asOf) : cell;
  };
  for (const r of rows) {
    if (r.t < from) continue;
    const k = `${r.channel} ${r.service}`;
    const a = agg.get(k) ?? { n: 0, hit: 0, abs: [], signed: 0, paid: 0, levels: {} };
    agg.set(k, a);
    a.n++;
    const e = est(r);
    if (!e) continue;
    a.hit++; a.abs.push(Math.abs(e.price - r.cost)); a.signed += e.price - r.cost; a.paid += r.cost;
    a.levels[e.level] = (a.levels[e.level] ?? 0) + 1;
    if (e.zipExtra) a.levels.zipExtra = (a.levels.zipExtra ?? 0) + 1;
  }
  console.log(`labels in table: ${rows.length}; evaluated: last ${days} days`);
  for (const [k, a] of [...agg].sort()) {
    const w = (x: number) => pct(a.abs.filter((d) => d <= x).length, a.hit);
    console.log(`${k.padEnd(22)} n=${String(a.n).padStart(4)} covered ${pct(a.hit, a.n).padStart(4)} | median |err| $${med(a.abs).toFixed(2)} | within $0.50 ${w(0.5)}, $1 ${w(1)}, $3 ${w(3)} | bias ${(100 * a.signed / a.paid).toFixed(1)}% | ${JSON.stringify(a.levels)}`);
  }
}
main().catch((e) => { console.error(e); process.exitCode = 1; }).finally(() => prisma.$disconnect());
