import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../../api/client";

// Admin › Routing: which office should print and ship a shipping order (docs/routing-plan.md).
// Shadow mode: decisions are only written to a log and shown here. Live mode and file
// distribution appear only on a server started for them (the rehearsal; later the pilot).

type RoutedOffice = "DETROIT" | "NASHVILLE";
const OFFICES: RoutedOffice[] = ["DETROIT", "NASHVILLE"];
const NAME: Record<string, string> = { TEXAS: "Texas", DETROIT: "Detroit", NASHVILLE: "Nashville", OTHER: "Other" };
const DAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

interface OfficeCfg {
  enabled: boolean; paused: boolean; uvOpen: boolean;
  expressCutoffHour: number; cutoffHour: number;
  workDays: number[]; holidays: string[];
  capDtf: number | null; capUv: number | null; maxOrderInches: number | null;
  states: string[];
}
interface Config {
  mode: "OFF" | "SHADOW" | "LIVE";
  liveSince: string | null;
  distributor: boolean;
  stores: string[];
  minSaving: number;
  texasExpressCutoffHour: number;
  weight: { baseLb: number; lbPerInch: number };
  offices: Record<RoutedOffice, OfficeCfg>;
}
interface Price { price: number; n: number; zone: number; level: string; zipExtra: number }
interface Report {
  days: number; orders: number; moved: number; saving: number; savingPer28: number;
  vsToday: { orders: number; saving: number; savingPer28: number };
  rules: { rule: string; moved: boolean; reason: string; n: number }[];
  flows: { from: string; to: string; n: number; inches: number; saving: number; unpriced: number; byService: Record<string, { n: number; saving: number }> }[];
  load: Record<string, { days: { day: string; dtf: number; uv: number; orders: number }[]; sundayInches: number }>;
  accuracy: { office: string; service: string; n: number; priced: number; within50: number; within100: number; within300: number; estimated: number; paid: number }[];
}
interface Sync { shipstationAt?: string; shopifyAt?: string; errors?: Record<string, string>; counts?: Record<string, number> }
interface ReportResponse {
  from: string; report: Report; sync: Sync;
  labels: { source: string; office: string; n: number; newest: string | null }[];
}
interface EventRow {
  id: string; orderName: string; storeCode: string; orderDate: string;
  office: string; defaultOffice: string; rule: string; saving: number | null; prodDay: string | null;
  inches: number; reason: string; service: string | null; zip: string | null; state: string | null;
  weightLb: number | null; prices: Partial<Record<string, Price | null>>;
}

const money = (n: number) => `$${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const int = (n: number) => Math.round(n).toLocaleString("en-US");
const pct = (a: number, b: number) => (b ? `${Math.round((a / b) * 100)}%` : "—");
const texasTime = (iso: string) =>
  new Date(iso).toLocaleString("en-US", { timeZone: "America/Chicago", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
const errText = (e: unknown) => (e instanceof Error ? e.message : "Failed");

export default function RoutingAdmin() {
  const qc = useQueryClient();
  const { data } = useQuery({ queryKey: ["routing-config"], queryFn: () => api.get<{ config: Config; liveAllowed?: boolean }>("/routing/config") });
  const [draft, setDraft] = useState<Config | null>(null);
  useEffect(() => { if (data?.config) setDraft(data.config); }, [data]);

  const save = useMutation({
    mutationFn: (body: Partial<Config>) => api.put<{ config: Config; liveAllowed?: boolean }>("/routing/config", body),
    onSuccess: (r) => { qc.setQueryData(["routing-config"], r); qc.invalidateQueries({ queryKey: ["routing-report"] }); qc.invalidateQueries({ queryKey: ["routing-files"] }); },
    onError: (e) => alert(errText(e)),
  });

  if (!draft || !data) return <div className="admin-section"><p className="muted">Loading…</p></div>;
  const saved = data.config;
  const live = !!data.liveAllowed;
  const fixed = { mode: saved.mode, distributor: saved.distributor, liveSince: saved.liveSince }; // switched on their own, at once
  const dirty = JSON.stringify({ ...draft, ...fixed }) !== JSON.stringify(saved);
  const setOffice = (o: RoutedOffice, patch: Partial<OfficeCfg>) =>
    setDraft({ ...draft, offices: { ...draft.offices, [o]: { ...draft.offices[o], ...patch } } });

  const switchMode = (mode: "OFF" | "SHADOW" | "LIVE") => {
    if (mode === saved.mode) return;
    const ask = mode === "LIVE"
      ? "Turn LIVE routing ON?\n\nFrom now on every new shipping order is assigned to an office, and its files go to that office's folder when file distribution is on. Orders placed before this moment keep their home office."
      : mode === "SHADOW"
        ? "Turn shadow mode ON?\n\nEvery new shipping order gets a decision written to the log. Nothing changes for staff, folders, ShipStation or the printer PCs."
        : "Turn routing OFF?\n\nNew orders are no longer decided. Orders already assigned keep their office; the log so far is kept.";
    if (window.confirm(ask)) save.mutate({ mode });
  };
  const switchFiles = (on: boolean) => {
    if (on === saved.distributor) return;
    const ask = on
      ? "Turn file distribution ON?\n\nFiles uploaded to the entry folder are moved to their office and type folder. Files put into an office folder by hand are never touched."
      : "Turn file distribution OFF?\n\nNothing is moved any more. Files uploaded to the entry folder stay there and operators see them again; designers place files by hand.";
    if (window.confirm(ask)) save.mutate({ distributor: on });
  };

  return (
    <div className="admin-section routing-admin">
      <p className="muted">
        Sends a shipping order to the office whose label is cheapest — Texas, Detroit or Nashville — when that
        saves at least the minimum below. Pickup orders are never touched. <b>Shadow</b> only writes the decision
        down so it can be checked here; orders keep going where they go today.
      </p>

      <div className="admin-form">
        <h3>Mode</h3>
        <div className="admin-form-row">
          <div className="routing-mode">
            <button className={saved.mode === "OFF" ? "active" : ""} onClick={() => switchMode("OFF")} disabled={save.isPending}>Off</button>
            <button className={saved.mode === "SHADOW" ? "active" : ""} onClick={() => switchMode("SHADOW")} disabled={save.isPending}>Shadow</button>
            {live
              ? <button className={saved.mode === "LIVE" ? "active" : ""} onClick={() => switchMode("LIVE")} disabled={save.isPending}>Live</button>
              : <button disabled title="Not available yet">Live</button>}
          </div>
          <span className="muted">
            {saved.mode === "OFF" && "Off — nothing is decided or logged."}
            {saved.mode === "SHADOW" && "Shadow — decisions are logged; nothing else changes."}
            {saved.mode === "LIVE" && `Live — new shipping orders are assigned to an office${saved.liveSince ? ` (orders since ${texasTime(saved.liveSince)})` : ""}.`}
          </span>
        </div>
        {live && (
          <div className="admin-form-row">
            <label>File distribution</label>
            <div className="routing-mode">
              <button className={!saved.distributor ? "active" : ""} onClick={() => switchFiles(false)} disabled={save.isPending}>Off</button>
              <button className={saved.distributor ? "active" : ""} onClick={() => switchFiles(true)} disabled={save.isPending}>On</button>
            </div>
            <span className="muted">
              {saved.distributor
                ? "On — files uploaded to the entry folder are moved to their office and type folder."
                : "Off — nothing is moved; files are placed by hand."}
            </span>
          </div>
        )}
      </div>

      <div className="admin-form">
        <h3>Rules</h3>
        <div className="admin-form-row">
          <label className="inline">Minimum saving per label $
            <Num value={draft.minSaving} step={0.25} onChange={(v) => setDraft({ ...draft, minSaving: v ?? 0 })} />
          </label>
          <label className="inline" title="Next Day / Second Day orders placed in Texas from this hour on stay at their own office">Texas express cutoff (hour)
            <Num value={draft.texasExpressCutoffHour} onChange={(v) => setDraft({ ...draft, texasExpressCutoffHour: v ?? 16 })} />
          </label>
          <label className="inline" title="Parcel weight = base + lb per inch × print length">Parcel weight: base lb
            <Num value={draft.weight.baseLb} step={0.01} onChange={(v) => setDraft({ ...draft, weight: { ...draft.weight, baseLb: v ?? 0.07 } })} />
          </label>
          <label className="inline">lb per inch
            <Num value={draft.weight.lbPerInch} step={0.0001} wide onChange={(v) => setDraft({ ...draft, weight: { ...draft.weight, lbPerInch: v ?? 0.0039 } })} />
          </label>
        </div>
        <div className="admin-form-row">
          <label className="inline" title="Store codes, comma separated. Empty = every store.">Stores in scope
            <input style={{ width: 320 }} placeholder="all stores" value={draft.stores.join(", ")}
              onChange={(e) => setDraft({ ...draft, stores: e.target.value.split(",").map((s) => s.trim().toUpperCase()).filter(Boolean) })} />
          </label>
        </div>

        <table className="admin-table routing-offices">
          <thead>
            <tr>
              <th>Office</th><th>Takes orders</th><th>Paused</th><th>UV</th>
              <th title="Office-local hour. Next Day / Second Day orders from this hour on stay at their own office.">Express cutoff</th>
              <th title="Office-local hour. A Ground order from this hour on counts for the next working day.">Ground cutoff</th>
              <th>Working days</th>
              <th title="Inches of routed shipping orders per production day. Empty = no ceiling.">DTF in / day</th>
              <th title="Empty = no ceiling.">UV in / day</th>
              <th title="Orders longer than this stay at their own office. Empty = off.">Max order in</th>
            </tr>
          </thead>
          <tbody>
            {OFFICES.map((o) => {
              const c = draft.offices[o];
              return (
                <tr key={o}>
                  <td><b>{NAME[o]}</b></td>
                  <td><input type="checkbox" checked={c.enabled} onChange={(e) => setOffice(o, { enabled: e.target.checked })} /></td>
                  <td><input type="checkbox" checked={c.paused} onChange={(e) => setOffice(o, { paused: e.target.checked })} /></td>
                  <td><input type="checkbox" checked={c.uvOpen} onChange={(e) => setOffice(o, { uvOpen: e.target.checked })} /></td>
                  <td><Num value={c.expressCutoffHour} onChange={(v) => setOffice(o, { expressCutoffHour: v ?? 16 })} /></td>
                  <td><Num value={c.cutoffHour} onChange={(v) => setOffice(o, { cutoffHour: v ?? 16 })} /></td>
                  <td className="routing-days">
                    {DAYS.map((d, i) => (
                      <label key={d} className="inline-check">
                        <input type="checkbox" checked={c.workDays.includes(i + 1)}
                          onChange={(e) => setOffice(o, { workDays: e.target.checked ? [...c.workDays, i + 1].sort() : c.workDays.filter((x) => x !== i + 1) })} />
                        {d}
                      </label>
                    ))}
                  </td>
                  <td><Num value={c.capDtf} empty wide onChange={(v) => setOffice(o, { capDtf: v })} /></td>
                  <td><Num value={c.capUv} empty wide onChange={(v) => setOffice(o, { capUv: v })} /></td>
                  <td><Num value={c.maxOrderInches} empty wide onChange={(v) => setOffice(o, { maxOrderInches: v })} /></td>
                </tr>
              );
            })}
          </tbody>
        </table>

        {OFFICES.map((o) => (
          <div className="admin-form-row" key={o}>
            <label className="inline" title="Dates the office is closed, e.g. 2026-12-25, comma separated">{NAME[o]} closed on
              <ListInput style={{ width: 240 }} placeholder="2026-12-25, …" value={draft.offices[o].holidays} onChange={(v) => setOffice(o, { holidays: v })} />
            </label>
            <label className="inline" title="Used only when the price table cannot price an order">States when there is no price
              <ListInput style={{ width: 420 }} upper value={draft.offices[o].states} onChange={(v) => setOffice(o, { states: v })} />
            </label>
          </div>
        ))}

        <div className="admin-form-row">
          <button disabled={!dirty || save.isPending} onClick={() => save.mutate({ ...draft, ...fixed, shipFrom: undefined } as Partial<Config>)}>
            {save.isPending ? "Saving…" : dirty ? "Save settings" : "Saved"}
          </button>
          {dirty && <button className="link-btn" onClick={() => setDraft(saved)}>Discard changes</button>}
        </div>
      </div>

      {live && <Files distributing={saved.distributor} />}
      {live && <MoveOrder />}
      <ShipFrom />
      <ShadowReport />
      <Decisions live={saved.mode === "LIVE"} />
    </div>
  );
}

// ── Files: what the distributor on DTF Monitor is doing ──
interface Waiting { name: string; code: string; reason: string; since: string; ageSeconds: number; late: boolean }
interface Move { id: number; at: string; name: string; code: string; from: string; to: string; office: string; type: string; why: string; kind: string; undoneAt: string | null; cancelledAt: string | null }
interface FilesStatus { enabled: boolean; active: boolean; entry: string; lastScan: string | null; lastError: string; orderTrackerReachable: boolean | null; waiting: Waiting[]; late: number; moves: Move[]; undo?: UndoState }
interface UndoState { running: boolean; total: number; undone: number; skipped: { name: string; why: string }[]; skippedCount: number; startedAt: string | null; finishedAt: string | null }
const ago = (sec: number) => (sec < 90 ? `${sec} s` : sec < 5400 ? `${Math.round(sec / 60)} min` : `${(sec / 3600).toFixed(1)} h`);

function Files({ distributing }: { distributing: boolean }) {
  const qc = useQueryClient();
  const [hours, setHours] = useState<number | null>(1);
  // Putting files back runs on DTF Monitor in the background (about a second per file on
  // Dropbox); the status carries its progress, so look more often while it runs.
  const { data, error } = useQuery({
    queryKey: ["routing-files"], queryFn: () => api.get<FilesStatus>("/routing/files"), retry: false,
    refetchInterval: (q) => (q.state.data?.undo?.running ? 2000 : 10000),
  });
  const undo = useMutation({
    mutationFn: () => api.post<{ total: number }>("/routing/files/undo", { hours }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["routing-files"] }),
    onError: (e) => alert(errText(e)),
  });
  const u = data?.undo;
  return (
    <div className="routing-report">
      <h3>Files</h3>
      {error && <p className="muted">The file status cannot be read: {errText(error)}</p>}
      {data && (
        <>
          <p className="muted">
            Entry folder <b>{data.entry}</b>. {!data.enabled ? "The distributor is not started on DTF Monitor." : data.active ? "Distribution is running." : "Distribution is off: nothing is moved."}
            {data.lastScan && ` Last look ${texasTime(data.lastScan)}.`} {data.lastError && <b>{data.lastError}</b>}
          </p>
          <h4>Waiting in the entry folder{data.late ? ` — ${data.late} for more than 10 minutes` : ""}</h4>
          <table className="report-table">
            <thead><tr><th>File</th><th>Order</th><th>Why it waits</th><th className="num">For</th></tr></thead>
            <tbody>
              {data.waiting.map((w) => (
                <tr key={w.name} className={w.late ? "routing-late" : ""}>
                  <td>{w.name}</td><td className="rt-key">{w.code}</td><td>{w.reason}</td><td className="num">{ago(w.ageSeconds)}</td>
                </tr>
              ))}
              {data.waiting.length === 0 && <tr><td colSpan={4} className="muted">Nothing is waiting.</td></tr>}
            </tbody>
          </table>
          <h4>Latest files placed</h4>
          <table className="report-table">
            <thead><tr><th>When (Texas)</th><th>File</th><th>Order</th><th>Went to</th><th>Why</th><th></th></tr></thead>
            <tbody>
              {data.moves.slice(0, 60).map((m) => (
                <tr key={m.id} className={m.undoneAt ? "routing-stay" : ""}>
                  <td>{texasTime(m.at)}</td><td>{m.name}</td><td className="rt-key">{m.code}</td>
                  <td className="rt-key">{m.office}/{m.type}</td><td className="muted">{m.why}</td>
                  <td>{m.undoneAt ? "put back" : m.cancelledAt ? <b>order cancelled</b> : m.kind === "reroute" ? "office changed" : ""}</td>
                </tr>
              ))}
              {data.moves.length === 0 && <tr><td colSpan={6} className="muted">Nothing yet.</td></tr>}
            </tbody>
          </table>
          {u?.running && <p><b>Putting files back: {u.undone + u.skippedCount} of {u.total}…</b></p>}
          {u && !u.running && u.finishedAt && (
            <p className="muted">
              Last put-back ({texasTime(u.finishedAt)}): {u.undone} file(s) back in the entry folder
              {u.skippedCount ? `, ${u.skippedCount} left where they are — ${u.skipped.slice(0, 5).map((x) => `${x.name}: ${x.why}`).join("; ")}${u.skippedCount > 5 ? " …" : ""}` : ""}.
            </p>
          )}
          {!distributing && !u?.running && data.moves.some((m) => !m.undoneAt) && (
            <div className="admin-form-row">
              <span>Put the files placed in the last</span>
              <Num value={hours} onChange={setHours} step={0.5} />
              <span>hours back into the entry folder</span>
              <button disabled={!hours || undo.isPending} onClick={() => { if (window.confirm(`Put the files placed in the last ${hours} hours back into the entry folder?\n\nFiles an operator already took stay where they are.`)) undo.mutate(); }}>
                {undo.isPending ? "Putting back…" : "Put back"}
              </button>
            </div>
          )}
        </>
      )}
    </div>
  );
}

// ── Ship-from: the ShipStation address of orders sent to Detroit / Nashville (plan §3.3) ──
type SfMode = "OFF" | "DRY" | "ON";
interface SfRow { id: string; orderName: string; storeCode: string; office: string; state: string; note: string | null; real: boolean; firstAt: string; writtenAt: string | null; updatedAt: string }
interface SfView {
  mode: SfMode; effective: SfMode; writeAllowed: boolean;
  warehouses: Record<RoutedOffice, number | null>; refreshMinutes: number | null;
  refresh: { at?: string; ok?: boolean; message?: string };
  locations: { id: number; name: string; place: string }[];
  detected: Record<RoutedOffice, number | null> | null;
  error: string | null;
  state: { at?: string; error?: string | null; did?: Record<string, number>; halt?: { at: string; orderName: string; why: string } | null };
  counts: Record<string, number>; attention: SfRow[]; recent: SfRow[];
}
const SF_STATE: Record<string, string> = {
  WAITING: "waiting for ShipStation", DRY: "dry run", WRITTEN: "set", OK: "right", LOCKED: "cannot be changed",
  MISSING: "not in ShipStation", AMBIGUOUS: "needs a person", ERROR: "failed", SKIPPED: "skipped",
};

function ShipFrom() {
  const qc = useQueryClient();
  const { data, error } = useQuery({ queryKey: ["routing-shipfrom"], queryFn: () => api.get<SfView>("/routing/shipfrom"), refetchInterval: 30000, retry: false });
  const [refreshEvery, setRefreshEvery] = useState<number | null | undefined>(undefined); // undefined = not edited
  const done = () => { setRefreshEvery(undefined); qc.invalidateQueries({ queryKey: ["routing-shipfrom"] }); };
  const save = useMutation({
    mutationFn: (body: { mode?: SfMode; warehouses?: Partial<Record<RoutedOffice, number | null>>; refreshMinutes?: number | null }) => api.put("/routing/shipfrom", body),
    onSuccess: done, onError: (e) => alert(errText(e)),
  });
  const run = useMutation({ mutationFn: () => api.post("/routing/shipfrom/run", {}), onSuccess: done, onError: (e) => alert(errText(e)) });
  const retry = useMutation({ mutationFn: (id: string) => api.post(`/routing/shipfrom/${id}/retry`, {}), onSuccess: done, onError: (e) => alert(errText(e)) });
  if (error) return <div className="routing-report"><h3>Ship-from in ShipStation</h3><p className="muted">Cannot be read: {errText(error)}</p></div>;
  if (!data) return null;

  const nameOf = (id: number | null) => data.locations.find((l) => l.id === id)?.name ?? (id ? `location ${id}` : "not chosen");
  const chosen = OFFICES.every((o) => data.warehouses[o]);
  const setMode = (mode: SfMode) => {
    if (mode === data.mode) return;
    const ask = mode === "ON"
      ? `Switch the ship-from writer ON?\n\nOrders assigned to Detroit get "${nameOf(data.warehouses.DETROIT)}" and orders assigned to Nashville get "${nameOf(data.warehouses.NASHVILLE)}" as their ship-from location in ShipStation.${data.writeAllowed ? "" : "\n\nThis server is not started for writing yet: it will only say what it would do."}`
      : mode === "DRY" ? "Dry run: the writer looks every order up in ShipStation and says what it would change. Nothing is written."
        : "Switch the ship-from writer OFF? The teams choose the address by hand again.";
    if (window.confirm(ask)) save.mutate({ mode });
  };
  const every = refreshEvery === undefined ? data.refreshMinutes : refreshEvery;
  const n = (k: string) => data.counts[k] ?? 0;

  return (
    <div className="routing-report">
      <h3>Ship-from in ShipStation</h3>
      <p className="muted">
        An order assigned to Detroit or Nashville has to get its label from that office's address. The writer sets the order's ship-from location in
        ShipStation — that one field, nothing else — so nobody picks an address by hand. Orders whose label is already bought are never touched.
      </p>
      {data.state.halt && (
        <p className="routing-late" style={{ padding: "8px 10px" }}>
          <b>The writer stopped itself at {data.state.halt.orderName} ({texasTime(data.state.halt.at)}):</b> {data.state.halt.why}.
          Look at that order in ShipStation before switching the writer on again.
        </p>
      )}
      {data.error && <p><b>ShipStation: {data.error}</b></p>}
      <div className="admin-form-row">
        <label className="inline">Writer
          <select value={data.mode} disabled={save.isPending} onChange={(e) => setMode(e.target.value as SfMode)}>
            <option value="OFF">Off</option>
            <option value="DRY">Dry run (writes nothing)</option>
            <option value="ON" disabled={!chosen}>On</option>
          </select>
        </label>
        {OFFICES.map((o) => (
          <label className="inline" key={o}>{NAME[o]} ships from
            <select value={data.warehouses[o] ?? ""} disabled={save.isPending || data.mode !== "OFF"} title={data.mode !== "OFF" ? "Switch the writer off to change the location" : ""}
              onChange={(e) => save.mutate({ warehouses: { [o]: e.target.value ? Number(e.target.value) : null } })}>
              <option value="">— choose —</option>
              {data.locations.map((l) => <option key={l.id} value={l.id}>{l.name} ({l.place}){data.detected?.[o] === l.id ? " ✓" : ""}</option>)}
            </select>
          </label>
        ))}
        <button disabled={run.isPending || data.mode === "OFF"} onClick={() => run.mutate()}>{run.isPending ? "Checking…" : "Check now"}</button>
      </div>
      {data.mode === "ON" && data.effective !== "ON" && <p><b>This server is not started for writing to ShipStation yet: “On” only says what it would do.</b></p>}
      <div className="admin-form-row">
        <label className="inline" title="ShipStation fetches the stores' new orders by itself only every two to three hours. Blank = leave it to ShipStation.">
          Ask ShipStation to fetch new orders every
          <Num value={every} onChange={(v) => setRefreshEvery(v)} empty />
          minutes
        </label>
        {refreshEvery !== undefined && refreshEvery !== data.refreshMinutes && (
          <button disabled={save.isPending} onClick={() => save.mutate({ refreshMinutes: refreshEvery && refreshEvery > 0 ? refreshEvery : null })}>Save</button>
        )}
        <span className="muted">
          {!data.refreshMinutes ? "Not asking: ShipStation fetches on its own schedule."
            : !data.writeAllowed ? "Set, but this server is not started for it yet."
              : data.refresh.at ? `Last asked ${texasTime(data.refresh.at)}${data.refresh.ok === false ? ` — failed: ${data.refresh.message}` : ""}` : "Not asked yet."}
        </span>
      </div>
      <p className="muted">
        {data.state.at ? `Last look ${texasTime(data.state.at)}.` : "Has not run yet."} {data.state.error && <b>{data.state.error} </b>}
        Last 21 days: {n("WRITTEN") + n("OK")} set or already right, {n("WAITING")} waiting for ShipStation to fetch the order, {n("DRY")} dry-run lines,{" "}
        {n("LOCKED") + n("MISSING") + n("AMBIGUOUS") + n("ERROR")} for a person.
      </p>
      <h4>Needs a person</h4>
      <table className="report-table">
        <thead><tr><th>Order</th><th>Store</th><th>Should ship from</th><th>State</th><th>Why</th><th></th></tr></thead>
        <tbody>
          {data.attention.map((r) => (
            <tr key={r.id}>
              <td className="rt-key">{r.orderName}</td><td>{r.storeCode}</td><td>{NAME[r.office] ?? r.office}</td><td>{SF_STATE[r.state] ?? r.state}</td><td>{r.note}</td>
              <td><button className="link-btn" disabled={retry.isPending} onClick={() => retry.mutate(r.id)}>Look again</button></td>
            </tr>
          ))}
          {data.attention.length === 0 && <tr><td colSpan={6} className="muted">Nothing.</td></tr>}
        </tbody>
      </table>
      <h4>Latest</h4>
      <table className="report-table">
        <thead><tr><th>When (Texas)</th><th>Order</th><th>Store</th><th>Ships from</th><th>State</th><th>What</th></tr></thead>
        <tbody>
          {data.recent.map((r) => (
            <tr key={r.id} className={r.state === "DRY" ? "routing-stay" : ""}>
              <td>{texasTime(r.updatedAt)}</td><td className="rt-key">{r.orderName}</td><td>{r.storeCode}</td><td>{NAME[r.office] ?? r.office}</td>
              <td>{SF_STATE[r.state] ?? r.state}{!r.real ? " (shadow)" : ""}</td><td className="muted">{r.note}</td>
            </tr>
          ))}
          {data.recent.length === 0 && <tr><td colSpan={6} className="muted">Nothing yet.</td></tr>}
        </tbody>
      </table>
    </div>
  );
}

// ── One order to another office, by hand ──
interface FoundOrder { id: string; orderName: string; storeCode: string; isPickup: boolean; status: string; orderDate: string; displayShippingMethod: string; shipState: string | null; shipZip: string | null; routeOffice: string | null; routeRule: string | null; routeBy: string | null; homeOffice: string | null }
function MoveOrder() {
  const qc = useQueryClient();
  const [q, setQ] = useState("");
  const [office, setOffice] = useState("TEXAS");
  const [reason, setReason] = useState("");
  const find = useQuery({ queryKey: ["routing-order", q], queryFn: () => api.get<{ orders: FoundOrder[] }>(`/routing/orders?q=${encodeURIComponent(q)}`), enabled: q.trim().length >= 3 });
  const o = find.data?.orders[0];
  const move = useMutation({
    mutationFn: () => api.put(`/routing/orders/${o?.id}/office`, { office, reason }),
    onSuccess: () => { setReason(""); qc.invalidateQueries({ queryKey: ["routing-order"] }); qc.invalidateQueries({ queryKey: ["routing-events"] }); },
    onError: (e) => alert(errText(e)),
  });
  const now = o ? (o.routeOffice ?? o.homeOffice) : null;
  return (
    <div className="admin-form">
      <h3>Move one order to another office</h3>
      <div className="admin-form-row">
        <label>Order</label>
        <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="PRO12345" style={{ width: 130 }} />
        {q.trim().length >= 3 && find.data && !o && <span className="muted">No such order.</span>}
        {o && (
          <span className="muted">
            {o.orderName} · {o.storeCode} · {o.isPickup ? `pickup (${o.displayShippingMethod})` : `ships to ${[o.shipState, o.shipZip].filter(Boolean).join(" ") || "?"}`} ·
            {o.isPickup ? " printed at its pickup point's office" : <> now <b>{NAME[now ?? ""] ?? now}</b>{o.routeBy ? ` (set by ${o.routeBy})` : o.routeOffice ? ` (rule ${o.routeRule})` : " (home office)"}</>}
            {o.status === "CANCELLED" && " · cancelled"}
          </span>
        )}
      </div>
      {o && !o.isPickup && o.status !== "CANCELLED" && (
        <div className="admin-form-row">
          <label>Send to</label>
          <select value={office} onChange={(e) => setOffice(e.target.value)}>
            {["TEXAS", "DETROIT", "NASHVILLE"].map((x) => <option key={x} value={x}>{NAME[x]}</option>)}
          </select>
          <input value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Reason (kept in the log)" style={{ width: 280 }} />
          <button disabled={office === now || reason.trim().length < 3 || move.isPending} onClick={() => move.mutate()}>{move.isPending ? "Moving…" : "Move"}</button>
          <span className="muted">Files of this order that nobody has taken yet follow within a minute.</span>
        </div>
      )}
    </div>
  );
}

/** Number box; with `empty`, a blank box means "no value" (null). */
function Num({ value, onChange, step, empty, wide }: { value: number | null; onChange: (v: number | null) => void; step?: number; empty?: boolean; wide?: boolean }) {
  return (
    <input type="number" min={0} step={step ?? 1} className={wide ? "w-narrow routing-num" : "w-num"} value={value ?? ""}
      placeholder={empty ? "none" : undefined}
      onChange={(e) => {
        const n = e.target.value === "" ? null : Number(e.target.value);
        onChange(n != null && isFinite(n) && n >= 0 ? n : null);
      }} />
  );
}

/** Comma-separated list; keeps what is being typed and hands the list over on blur. */
function ListInput({ value, onChange, upper, style, placeholder }: { value: string[]; onChange: (v: string[]) => void; upper?: boolean; style?: React.CSSProperties; placeholder?: string }) {
  const [text, setText] = useState(value.join(", "));
  useEffect(() => { setText(value.join(", ")); }, [value.join(",")]); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <input style={style} placeholder={placeholder} value={text} onChange={(e) => setText(e.target.value)}
      onBlur={() => onChange(text.split(",").map((s) => (upper ? s.trim().toUpperCase() : s.trim())).filter(Boolean))} />
  );
}

function ShadowReport() {
  const qc = useQueryClient();
  const [days, setDays] = useState(14);
  const { data, isFetching } = useQuery({
    queryKey: ["routing-report", days],
    queryFn: () => api.get<ReportResponse>(`/routing/report?days=${days}`),
    refetchInterval: 60000,
  });
  const sync = useMutation({
    mutationFn: () => api.post("/routing/sync"),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["routing-report"] }),
    onError: (e) => alert(errText(e)),
  });
  const r = data?.report;
  const errors = Object.entries(data?.sync.errors ?? {});

  return (
    <div className="routing-report">
      <div className="admin-form-row">
        <h3 style={{ margin: 0 }}>Shadow report</h3>
        <select value={days} onChange={(e) => setDays(Number(e.target.value))}>
          {[1, 7, 14, 28, 60].map((d) => <option key={d} value={d}>{d === 1 ? "today" : `last ${d} days`}</option>)}
        </select>
        {data && <span className="muted">shipping orders since {data.from}{isFetching ? " · refreshing…" : ""}</span>}
      </div>

      {!r ? <p className="muted">Loading…</p> : r.orders === 0 ? (
        <p className="report-empty">No shadow decisions in this period yet. They appear here as new shipping orders arrive while the mode is Shadow.</p>
      ) : (
        <>
          <div className="report-cards">
            <Card n={int(r.orders)} label="shipping orders decided" />
            <Card n={`${int(r.moved)} · ${pct(r.moved, r.orders)}`} label="would change office" />
            <Card n={money(r.saving)} label="label saving vs. home office" />
            <Card n={money(r.savingPer28)} label="at this rate, per 28 days" />
            <Card n={money(r.vsToday.savingPer28)} label={`per 28 days vs. where they really shipped (${int(r.vsToday.orders)} orders)`} />
          </div>

          <h4>Where orders would go</h4>
          <table className="report-table">
            <thead><tr><th>Home office</th><th>Decision</th><th className="num">Orders</th><th className="num">Inches</th><th className="num">Saving</th><th>By service</th></tr></thead>
            <tbody>
              {r.flows.map((f) => (
                <tr key={f.from + f.to} className={f.from === f.to ? "routing-stay" : ""}>
                  <td>{NAME[f.from] ?? f.from}</td>
                  <td className="rt-key">{f.from === f.to ? "stays" : `→ ${NAME[f.to] ?? f.to}`}</td>
                  <td className="num">{int(f.n)}</td>
                  <td className="num">{int(f.inches)}</td>
                  <td className="num">{f.from === f.to ? "" : money(f.saving)}</td>
                  <td className="muted">
                    {Object.entries(f.byService).map(([s, v]) => `${s} ${v.n} / ${money(v.saving)}`).join(" · ")}
                    {f.unpriced > 0 && ` · ${f.unpriced} by state list (no price)`}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>

          <h4>Why</h4>
          <table className="report-table">
            <thead><tr><th>Rule</th><th></th><th>Reason</th><th className="num">Orders</th></tr></thead>
            <tbody>
              {r.rules.map((x) => (
                <tr key={x.rule + x.moved + x.reason} className={x.moved ? "" : "routing-stay"}>
                  <td>{x.rule}</td><td className="rt-key">{x.moved ? "moves" : "stays"}</td><td>{x.reason}</td><td className="num">{int(x.n)}</td>
                </tr>
              ))}
            </tbody>
          </table>

          <h4>Load the offices would get (inches per production day)</h4>
          <div className="routing-load">
            {OFFICES.map((o) => {
              const l = r.load[o];
              const max = Math.max(1, ...(l?.days ?? []).map((d) => d.dtf + d.uv));
              return (
                <table className="report-table" key={o}>
                  <thead><tr><th>{NAME[o]}</th><th className="num">Orders</th><th className="num">DTF in</th><th className="num">UV in</th></tr></thead>
                  <tbody>
                    {(l?.days ?? []).map((d) => (
                      <tr key={d.day}>
                        <td>{d.day}<div className="rt-bar" style={{ width: `${Math.round(((d.dtf + d.uv) / max) * 100)}%` }} /></td>
                        <td className="num">{int(d.orders)}</td><td className="num">{int(d.dtf)}</td><td className="num">{int(d.uv)}</td>
                      </tr>
                    ))}
                    {(l?.days ?? []).length === 0 && <tr><td colSpan={4} className="muted">nothing yet</td></tr>}
                  </tbody>
                  {l && l.sundayInches > 0 && <tfoot><tr><td colSpan={4}>+ {int(l.sundayInches)} in from Sunday orders (printed Monday, outside the daily ceiling)</td></tr></tfoot>}
                </table>
              );
            })}
          </div>

          <h4>Price table against labels really bought</h4>
          <table className="report-table">
            <thead>
              <tr><th>Shipped from</th><th>Service</th><th className="num">Labels</th><th className="num">Within $0.50</th><th className="num">Within $1</th><th className="num">Within $3</th><th className="num">Estimated</th><th className="num">Paid</th><th className="num">Difference</th></tr>
            </thead>
            <tbody>
              {r.accuracy.map((a) => (
                <tr key={a.office + a.service}>
                  <td>{NAME[a.office] ?? a.office}</td><td>{a.service}</td><td className="num">{int(a.n)}</td>
                  <td className="num">{pct(a.within50, a.priced)}</td><td className="num">{pct(a.within100, a.priced)}</td><td className="num">{pct(a.within300, a.priced)}</td>
                  <td className="num">{money(a.estimated)}</td><td className="num">{money(a.paid)}</td>
                  <td className="num">{a.paid ? `${(((a.estimated - a.paid) / a.paid) * 100).toFixed(1)}%` : "—"}</td>
                </tr>
              ))}
              {r.accuracy.length === 0 && <tr><td colSpan={9} className="muted">No labels for these orders yet — they show up after the orders ship.</td></tr>}
            </tbody>
          </table>
          <p className="report-note">Each label is priced by the table at the weight written on the label, for the office that shipped it. The total per row matters most: it shows whether the table runs high or low.</p>
        </>
      )}

      <h4>Label prices feeding the table</h4>
      <table className="report-table">
        <thead><tr><th>Source</th><th>Office</th><th className="num">Labels</th><th>Newest label</th></tr></thead>
        <tbody>
          {(data?.labels ?? []).map((l) => (
            <tr key={l.source + l.office}>
              <td>{l.source === "shipstation" ? "ShipStation" : l.source === "shopify" ? "Shopify Shipping" : l.source}</td>
              <td>{NAME[l.office] ?? l.office}</td><td className="num">{int(l.n)}</td><td>{l.newest ? texasTime(l.newest) : "—"}</td>
            </tr>
          ))}
          {data && data.labels.length === 0 && <tr><td colSpan={4} className="muted">No labels loaded yet.</td></tr>}
        </tbody>
      </table>
      <div className="admin-form-row" style={{ marginTop: 8 }}>
        <button className="toolbar-btn" onClick={() => sync.mutate()} disabled={sync.isPending}>{sync.isPending ? "Reading labels…" : "Read new labels now"}</button>
        <span className="muted">
          ShipStation read {data?.sync.shipstationAt ? texasTime(data.sync.shipstationAt) : "never"} · Shopify read {data?.sync.shopifyAt ? texasTime(data.sync.shopifyAt) : "never"} (Texas time)
        </span>
      </div>
      {errors.map(([k, v]) => <p key={k} className="routing-error">Could not read {k}: {v}</p>)}
    </div>
  );
}

function Card({ n, label }: { n: string; label: string }) {
  return <div className="report-card"><span className="rc-num">{n}</span><span className="rc-lbl">{label}</span></div>;
}

function Decisions({ live }: { live: boolean }) {
  const [moved, setMoved] = useState(true);
  const { data } = useQuery({
    queryKey: ["routing-events", moved, live],
    queryFn: () => api.get<{ events: EventRow[] }>(`/routing/events?limit=200${moved ? "&moved=1" : ""}${live ? "&mode=LIVE" : ""}`),
    refetchInterval: 60000,
  });
  const price = (e: EventRow, o: string) => {
    const p = e.prices[o];
    return p ? <span title={`zone ${p.zone} · ${p.n} labels · ${p.level}${p.zipExtra ? ` · +${money(p.zipExtra)} for this ZIP` : ""}`}>{money(p.price)}</span> : <span className="muted">—</span>;
  };
  return (
    <div className="routing-report">
      <div className="admin-form-row">
        <h3 style={{ margin: 0 }}>{live ? "Latest assignments" : "Latest decisions"}</h3>
        <label className="inline-check"><input type="checkbox" checked={moved} onChange={(e) => setMoved(e.target.checked)} /> only orders that {live ? "left" : "would change"} their home office</label>
      </div>
      <table className="report-table routing-events">
        <thead>
          <tr>
            <th>Ordered (Texas)</th><th>Order</th><th>Store</th><th>Home</th><th>Decision</th><th>Rule</th><th>Service</th><th>To</th>
            <th className="num">Inches</th><th className="num">Weight</th><th className="num">Texas</th><th className="num">Detroit</th><th className="num">Nashville</th><th className="num">Saving</th><th>Reason</th>
          </tr>
        </thead>
        <tbody>
          {(data?.events ?? []).map((e) => (
            <tr key={e.id} className={e.office === e.defaultOffice ? "routing-stay" : ""}>
              <td>{texasTime(e.orderDate)}</td><td className="rt-key">{e.orderName}</td><td>{e.storeCode}</td>
              <td>{NAME[e.defaultOffice] ?? e.defaultOffice}</td>
              <td className="rt-key">{e.office === e.defaultOffice ? "stays" : `→ ${NAME[e.office] ?? e.office}`}</td>
              <td>{e.rule}</td><td>{e.service ?? ""}</td><td>{[e.state, e.zip].filter(Boolean).join(" ")}</td>
              <td className="num">{e.inches ? int(e.inches) : ""}</td><td className="num">{e.weightLb != null ? `${e.weightLb.toFixed(1)} lb` : ""}</td>
              <td className="num">{price(e, "TEXAS")}</td><td className="num">{price(e, "DETROIT")}</td><td className="num">{price(e, "NASHVILLE")}</td>
              <td className="num">{e.saving != null && e.office !== e.defaultOffice ? money(e.saving) : ""}</td>
              <td className="muted">{e.reason}</td>
            </tr>
          ))}
          {data && data.events.length === 0 && <tr><td colSpan={15} className="muted">Nothing yet.</td></tr>}
        </tbody>
      </table>
    </div>
  );
}
