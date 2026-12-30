// One report for shadow decisions and simulator runs: why orders went where, what it
// would save, the load each office would get, and how the price table compares with what
// was really paid.
import { prisma } from "../db";
import { Office } from "./labelPrices";
import { Estimate, PriceTable, weightTier } from "./priceTable";

export interface EventLike {
  orderId: string;
  orderName: string;
  storeCode: string;
  orderDate: Date;
  office: string;
  defaultOffice: string;
  rule: string;
  saving: number | null;
  prodDay: string | null;
  dtfInches: number;
  uvInches: number;
  detail: unknown;
}
interface Detail {
  reason?: string; service?: string; zip?: string | null; biz?: boolean | null; weightLb?: number | null;
  prices?: Partial<Record<Office, Estimate | null>>;
}

export interface RoutingReport {
  days: number;
  orders: number;
  moved: number;
  saving: number; // vs. each order's default office
  savingPer28: number;
  vsToday: { orders: number; saving: number; savingPer28: number }; // vs. the office that really shipped / printed it
  rules: { rule: string; moved: boolean; reason: string; n: number }[];
  flows: { from: string; to: string; n: number; inches: number; saving: number; unpriced: number; byService: Record<string, { n: number; saving: number }> }[];
  load: Record<string, { days: { day: string; dtf: number; uv: number; orders: number }[]; sundayInches: number }>;
  accuracy: { office: string; service: string; n: number; priced: number; within50: number; within100: number; within300: number; estimated: number; paid: number }[];
  weightTiers: { n: number; same: number; lighter: number; heavier: number };
  printed: { printed: string; decided: string; n: number }[];
}

const round2 = (n: number) => Math.round(n * 100) / 100;
export const printedAt = (machine: string | null): Office | null =>
  !machine ? null : /^detroit/i.test(machine) ? "DETROIT" : /^nashville/i.test(machine) ? "NASHVILLE" : "TEXAS";
// "saving $0.31 is below $0.50" → one line per kind of reason, not per amount / day / item
const reasonKey = (r: string) => r.replace(/\$[\d.]+ is below \$[\d.]+/, "is below the threshold").replace(/: .*/, "").replace(/for \d{4}-\d\d-\d\d /, "");

export async function buildReport(events: EventLike[], table: PriceTable, days: number): Promise<RoutingReport> {
  const names = [...new Set(events.map((e) => e.orderName))];
  const labels: { orderName: string | null; storeCode: string | null; source: string; office: string; service: string; cost: number; weightLb: number | null }[] = [];
  const machines = new Map<string, string | null>();
  const shipTo = new Map<string, { shipZip: string | null; shipBiz: boolean | null }>();
  for (let i = 0; i < names.length; i += 2000) {
    const part = names.slice(i, i + 2000);
    labels.push(...(await prisma.labelPrice.findMany({
      where: { voided: false, orderName: { in: part } },
      select: { orderName: true, storeCode: true, source: true, office: true, service: true, cost: true, weightLb: true },
    })));
  }
  const ids = events.map((e) => e.orderId);
  for (let i = 0; i < ids.length; i += 2000) {
    for (const o of await prisma.order.findMany({ where: { id: { in: ids.slice(i, i + 2000) } }, select: { id: true, machineName: true, shipZip: true, shipBiz: true } })) {
      machines.set(o.id, o.machineName);
      shipTo.set(o.id, o);
    }
  }
  const labelsOf = new Map<string, typeof labels>();
  for (const l of labels) {
    for (const k of [`${l.storeCode}|${l.orderName}`]) labelsOf.set(k, [...(labelsOf.get(k) ?? []), l]);
  }

  const rules = new Map<string, RoutingReport["rules"][number]>();
  const flows = new Map<string, RoutingReport["flows"][number]>();
  const load: RoutingReport["load"] = { DETROIT: { days: [], sundayInches: 0 }, NASHVILLE: { days: [], sundayInches: 0 } };
  const dayMap = new Map<string, { day: string; dtf: number; uv: number; orders: number }>();
  const acc = new Map<string, { office: string; service: string; n: number; priced: number; abs: number[]; estimated: number; paid: number }>();
  const tiers = { n: 0, same: 0, lighter: 0, heavier: 0 };
  const printed = new Map<string, number>();
  let moved = 0, saving = 0, todayN = 0, todaySaving = 0;

  for (const e of events) {
    const d = (e.detail ?? {}) as Detail;
    const isMove = e.office !== e.defaultOffice;
    const rk = `${e.rule}|${isMove}|${reasonKey(d.reason ?? "")}`;
    const r = rules.get(rk) ?? { rule: e.rule, moved: isMove, reason: reasonKey(d.reason ?? ""), n: 0 };
    r.n++; rules.set(rk, r);

    const fk = `${e.defaultOffice}|${e.office}`;
    const f = flows.get(fk) ?? { from: e.defaultOffice, to: e.office, n: 0, inches: 0, saving: 0, unpriced: 0, byService: {} };
    f.n++; f.inches += e.dtfInches + e.uvInches;
    if (isMove) {
      moved++;
      if (e.saving == null) f.unpriced++;
      else {
        f.saving += e.saving; saving += e.saving;
        const s = (f.byService[d.service ?? "?"] ??= { n: 0, saving: 0 });
        s.n++; s.saving += e.saving;
      }
    }
    flows.set(fk, f);

    if (e.office !== "TEXAS") {
      if (e.prodDay) {
        const k = `${e.office}|${e.prodDay}`;
        const row = dayMap.get(k) ?? { day: e.prodDay, dtf: 0, uv: 0, orders: 0 };
        row.dtf += e.dtfInches; row.uv += e.uvInches; row.orders++;
        dayMap.set(k, row);
      } else if (load[e.office]) load[e.office].sundayInches += e.dtfInches + e.uvInches;
    }

    const ls = labelsOf.get(`${e.storeCode}|${e.orderName}`) ?? [];
    const one = ls.length === 1 ? ls[0] : null;
    const labelOffice = one && one.office !== "OTHER" ? (one.office as Office) : null;
    const was = labelOffice ?? printedAt(machines.get(e.orderId) ?? null);
    if (was) printed.set(`${was}|${e.office}`, (printed.get(`${was}|${e.office}`) ?? 0) + 1);
    const asOf = e.orderDate.getTime();
    const to = shipTo.get(e.orderId);
    const q = { service: d.service as "ground", destZip: to?.shipZip ?? d.zip ?? null, biz: to?.shipBiz ?? d.biz ?? null, storeCode: e.storeCode };

    // The price table against a real label, at the label's own declared weight.
    if (one && labelOffice && d.weightLb != null && one.service === d.service && one.weightLb && one.weightLb > 0 && !(labelOffice === "TEXAS" && one.source !== "shopify")) {
      const est = table.estimate({ ...q, office: labelOffice, weightLb: one.weightLb }, asOf);
      const k = `${labelOffice}|${one.service}`;
      const a = acc.get(k) ?? { office: labelOffice, service: one.service, n: 0, priced: 0, abs: [], estimated: 0, paid: 0 };
      a.n++;
      if (est) { a.priced++; a.abs.push(Math.abs(est.price - one.cost)); a.estimated += est.price; a.paid += one.cost; }
      acc.set(k, a);
      tiers.n++;
      const lt = weightTier(one.weightLb), gt = weightTier(d.weightLb);
      if (lt === gt) tiers.same++; else if (lt < gt) tiers.lighter++; else tiers.heavier++;
    }
    // Saving against where the order really went, both offices priced at the same weight.
    if (was && was !== e.office && d.weightLb != null && d.service && d.service !== "other") {
      const here = d.prices?.[was] ?? table.estimate({ ...q, office: was, weightLb: d.weightLb }, asOf);
      const there = d.prices?.[e.office as Office] ?? table.estimate({ ...q, office: e.office as Office, weightLb: d.weightLb }, asOf);
      if (here && there) { todayN++; todaySaving += here.price - there.price; }
    }
  }
  for (const [k, row] of dayMap) load[k.split("|")[0]]?.days.push({ ...row, dtf: Math.round(row.dtf), uv: Math.round(row.uv) });
  for (const o of Object.values(load)) { o.days.sort((a, b) => a.day.localeCompare(b.day)); o.sundayInches = Math.round(o.sundayInches); }
  const within = (xs: number[], x: number) => xs.filter((v) => v <= x).length;
  const per28 = (x: number) => round2((x / Math.max(1, days)) * 28);
  return {
    days, orders: events.length, moved, saving: round2(saving), savingPer28: per28(saving),
    vsToday: { orders: todayN, saving: round2(todaySaving), savingPer28: per28(todaySaving) },
    rules: [...rules.values()].sort((a, b) => b.n - a.n),
    flows: [...flows.values()].map((f) => ({ ...f, inches: Math.round(f.inches), saving: round2(f.saving) })).sort((a, b) => `${a.from}${a.to}`.localeCompare(`${b.from}${b.to}`)),
    load,
    accuracy: [...acc.values()].map((a) => ({
      office: a.office, service: a.service, n: a.n, priced: a.priced,
      within50: within(a.abs, 0.5), within100: within(a.abs, 1), within300: within(a.abs, 3),
      estimated: round2(a.estimated), paid: round2(a.paid),
    })).sort((a, b) => `${a.office}${a.service}`.localeCompare(`${b.office}${b.service}`)),
    weightTiers: tiers,
    printed: [...printed].map(([k, n]) => ({ printed: k.split("|")[0], decided: k.split("|")[1], n })).sort((a, b) => `${a.printed}${a.decided}`.localeCompare(`${b.printed}${b.decided}`)),
  };
}
