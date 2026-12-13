// "Check tracking": the carrier's current status for every labelled order of a list, from
// ShipStation's v2 API (SS_V2_API_KEY). The v2 tracking endpoint itself needs a plan upgrade,
// so this goes order by order: the order's shipments (external_shipment_id = order number),
// their labels, then GET /v2/labels/{id}/track for the newest live label. About a second per
// order, a few at a time; listing every label of the account instead took minutes. One run at
// a time; the result is written on each EmbOrder (trackStatus & co.), so every list shows it
// and a bulk "mark PRINTED" can use it.
import { prisma } from "../db";

export const v2Configured = () => !!process.env.SS_V2_API_KEY;
const BASE = "https://api.shipstation.com";
const CONCURRENCY = 4;

interface Label { label_id: string; created_at: string; voided: boolean; tracking_number: string; carrier_code: string; is_return_label?: boolean }
interface Track {
  status_code?: string; status_description?: string; carrier_status_description?: string; actual_delivery_date?: string | null;
  events?: { occurred_at: string; description: string }[];
}

async function v2<T>(path: string): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    const r = await fetch(BASE + path, { headers: { "API-Key": process.env.SS_V2_API_KEY! }, signal: AbortSignal.timeout(60_000) });
    if (r.status === 429 && attempt < 6) { await new Promise((f) => setTimeout(f, 3000 * (attempt + 1))); continue; }
    if (!r.ok) throw new Error(`ShipStation v2 ${r.status}: ${(await r.text()).slice(0, 200)}`);
    return (await r.json()) as T;
  }
}

/** The order's labels in ShipStation, oldest first (every shipment of the order number). */
async function labelsOf(orderNumber: string): Promise<Label[]> {
  const { shipments } = await v2<{ shipments: { shipment_id: string }[] }>(`/v2/shipments?external_shipment_id=${encodeURIComponent(orderNumber)}&page_size=25`);
  const labels: Label[] = [];
  for (const sh of shipments.slice(0, 8)) {
    const d = await v2<{ labels: Label[] }>(`/v2/labels?shipment_id=${encodeURIComponent(sh.shipment_id)}&page_size=25`);
    labels.push(...d.labels.filter((l) => !l.is_return_label));
  }
  return labels.sort((a, b) => a.created_at.localeCompare(b.created_at));
}

export interface JobState {
  running: boolean; kind: string | null; total: number; done: number;
  startedAt: string | null; finishedAt: string | null; error: string | null;
}
const job: JobState = { running: false, kind: null, total: 0, done: 0, startedAt: null, finishedAt: null, error: null };
export const trackingJob = (): JobState => ({ ...job });

/** Check the given orders (ids); runs in the background, progress in trackingJob(). */
export function startTrackingCheck(kind: string, ids: string[]): JobState {
  if (job.running) return trackingJob();
  if (!v2Configured()) throw new Error("SS_V2_API_KEY is not set");
  Object.assign(job, { running: true, kind, total: ids.length, done: 0, startedAt: new Date().toISOString(), finishedAt: null, error: null });
  run(ids).catch((e) => { job.error = (e as Error).message; console.error("Tracking check:", e); })
    .finally(() => { job.running = false; job.finishedAt = new Date().toISOString(); });
  return trackingJob();
}

async function checkOne(o: { id: string; orderNumber: string }, now: Date) {
  let data: Record<string, unknown>;
  try {
    const ls = await labelsOf(o.orderNumber);
    const live = ls.filter((l) => !l.voided);
    const l = (live.length ? live : ls).at(-1);
    if (!l) {
      data = { trackStatus: "NL", trackDesc: "No label found in ShipStation", trackEvent: null, trackEventAt: null, trackingNumber: null, carrier: null };
    } else {
      const t = await v2<Track>(`/v2/labels/${l.label_id}/track`);
      const ev = t.events?.[0];
      data = {
        trackStatus: t.status_code ?? "UN",
        trackDesc: t.carrier_status_description || t.status_description || null,
        trackEvent: ev?.description ?? null, trackEventAt: ev?.occurred_at ? new Date(ev.occurred_at) : null,
        trackingNumber: l.tracking_number, carrier: l.carrier_code,
      };
    }
  } catch (e) {
    data = { trackStatus: "ERR", trackDesc: (e as Error).message.slice(0, 200) };
  }
  await prisma.embOrder.update({ where: { id: o.id }, data: { ...data, trackCheckedAt: now } });
}

async function run(ids: string[]) {
  const queue = await prisma.embOrder.findMany({ where: { id: { in: ids } }, select: { id: true, orderNumber: true } });
  const now = new Date();
  const t0 = Date.now();
  const worker = async () => {
    for (let o = queue.shift(); o; o = queue.shift()) { await checkOne(o, now); job.done++; }
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  console.log(`Tracking check: ${job.done} orders in ${Math.round((Date.now() - t0) / 1000)} s`);
}
