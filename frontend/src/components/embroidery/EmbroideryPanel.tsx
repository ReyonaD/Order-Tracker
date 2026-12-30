import { useEffect, useRef, useState } from "react";
import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, getToken, qs } from "../../api/client";
import { ColDef, KIND_COLUMNS, KIND_LABEL, KIND_VIEWS, Kind, REAL_COLUMNS } from "./kinds";
import "./embroidery.css";

// One page per Etsy work type (Embroidery, Custom DTF, Laser, Apparel) over the same table of
// ShipStation orders. ShipStation fills the orders (every Etsy shop), Dropbox the design links,
// the packing-slip barcode PRINTED. The manual columns per kind come from kinds.ts.

interface Option { id: string; column: string; value: string; color: string; position: number }
interface Design { id: string; name: string; uploadedAt: string | null }
interface Item { name: string | null; sku: string | null; quantity: number; imageUrl: string | null; options: { name: string; value: string }[]; kind?: string }
interface EmbOrder {
  id: string; orderNumber: string; shopName: string | null; orderDate: string; shipByDate: string | null;
  ssStatus: string; shippedAt: string | null; customerName: string | null; products: string; items: Item[]; kinds: string[];
  customerService: string | null; orderStatus: string | null; designStatus: string | null; logoOrText: string | null;
  preparedBy: string | null; note: string | null; printStatus: string | null; printedAt: string | null; printedBy: string | null;
  fields: Record<string, string>; designs: Design[]; copies: number;
  trackStatus: string | null; trackDesc: string | null; trackEvent: string | null; trackEventAt: string | null; trackCheckedAt: string | null;
  trackingNumber: string | null; carrier: string | null;
}
interface SyncInfo { configured: boolean; last: { at: string; error: string | null } | null }
interface Meta {
  kind: Kind; options: Option[]; shops: string[]; counts: { todo: number; nolabel: number }; todoByKind: Record<string, number>; listFrom: string | null; ssWebUrl: string;
  sync: { shipstation: SyncInfo; dropbox: SyncInfo };
  tracking: { configured: boolean };
}
interface TrackJob { running: boolean; kind: string | null; total: number; done: number; startedAt: string | null; finishedAt: string | null; error: string | null }
interface TrackStatus { job: TrackJob; summary: Record<string, number>; checkedAt: string | null; total: number }
// ShipStation v2 tracking status codes → what the floor reads; NL / ERR are ours
const TRACK: Record<string, { label: string; cls: string; title: string }> = {
  DE: { label: "Delivered", cls: "de", title: "The carrier delivered the package" },
  SP: { label: "Delivered (locker)", cls: "de", title: "Delivered to a parcel locker / pickup point" },
  IT: { label: "In transit", cls: "it", title: "The carrier has the package and it is on its way" },
  AT: { label: "Delivery attempt", cls: "it", title: "The carrier tried to deliver" },
  AC: { label: "Accepted", cls: "ac", title: "The carrier received / scanned the package" },
  NY: { label: "Not in system", cls: "ny", title: "Label printed, the carrier has not scanned the package yet" },
  EX: { label: "Exception", cls: "ex", title: "The carrier reports a problem with the package" },
  UN: { label: "Unknown", cls: "un", title: "No tracking information yet" },
  NL: { label: "No label", cls: "un", title: "ShipStation has no label for this order number" },
  ERR: { label: "Lookup failed", cls: "un", title: "ShipStation did not answer for this label" },
};
const TRACK_ORDER = ["DE", "SP", "IT", "AT", "AC", "NY", "EX", "UN", "NL", "ERR"];
const trackOf = (code: string) => TRACK[code] ?? { label: code, cls: "un", title: code };
interface Rule { id: string; kind: string; field: "sku" | "name"; pattern: string; position: number }

// To do = label created and not printed (labels are bought in the morning, then the orders are produced)
const VIEW_DEFS: Record<string, { label: string; title: string }> = {
  todo: { label: "To do", title: "Label created, not printed yet" },
  nodesign: { label: "No design yet", title: "Not printed, no design file in Dropbox (READY DESIGN orders are left out)" },
  nolabel: { label: "No label yet", title: "Not printed, no label created in ShipStation yet" },
  printed: { label: "Printed", title: "Barcode scanned or marked PRINTED" },
  labelled: { label: "Label created", title: "Every order with a ShipStation label" },
  cancelled: { label: "Cancelled", title: "Cancelled in ShipStation or marked CANCELED" },
  all: { label: "All", title: "Every order of this work type" },
};
const API_URL = import.meta.env.VITE_API_URL ?? "/api";
const designUrl = (id: string) => `${API_URL}/embroidery/design/${id}?token=${encodeURIComponent(getToken() || "")}`;
/** the manual value of a column: a real column or the per-kind JSON bag */
const val = (o: EmbOrder, key: string): string | null => (REAL_COLUMNS.has(key) ? (o as unknown as Record<string, string | null>)[key] : o.fields?.[key]) ?? null;

const ink = (hex: string) => {
  const n = parseInt(hex.slice(1), 16);
  const l = (0.299 * (n >> 16) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255)) / 255;
  return l > 0.6 ? "#1f2328" : "#fff";
};
const day = (iso: string | null) => (iso ? new Date(iso).toLocaleDateString("en-US", { month: "numeric", day: "numeric", year: "numeric" }) : "—");
const stamp = (iso: string | null) => (iso ? new Date(iso).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) : "");
const ago = (iso: string) => {
  const m = Math.round((Date.now() - new Date(iso).getTime()) / 60000);
  return m < 1 ? "just now" : m < 60 ? `${m} min ago` : `${Math.round(m / 60)} h ago`;
};

export default function EmbroideryPanel({ kind = "EMBROIDERY" }: { kind?: Kind }) {
  const [tab, setTab] = useState<"orders" | "scan">("orders");
  const [lists, setLists] = useState(false);
  const [rules, setRules] = useState(false);
  const meta = useQuery({ queryKey: ["embMeta", kind], queryFn: () => api.get<Meta>(`/embroidery/meta${qs({ kind })}`), refetchInterval: 20_000 });
  return (
    <div className="emb-panel">
      <div className="emb-tabs">
        <button className={`emb-tab ${tab === "orders" ? "on" : ""}`} onClick={() => setTab("orders")}>Orders</button>
        <button className={`emb-tab ${tab === "scan" ? "on" : ""}`} onClick={() => setTab("scan")}>▥ Scan printed</button>
        <div className="emb-spacer" />
        {meta.data && <SyncBadge meta={meta.data} />}
        <button className="emb-btn" onClick={() => setLists(true)}>Edit lists</button>
        <button className="emb-btn" title="Which products count as embroidery, custom DTF, laser or apparel" onClick={() => setRules(true)}>Rules</button>
      </div>
      {tab === "orders" ? <OrdersTab kind={kind} meta={meta.data} /> : <ScanTab />}
      {lists && meta.data && <ListsEditor kind={kind} options={meta.data.options} onClose={() => setLists(false)} />}
      {rules && <RulesEditor onClose={() => setRules(false)} />}
    </div>
  );
}

function SyncBadge({ meta }: { meta: Meta }) {
  const qc = useQueryClient();
  const sync = useMutation({
    mutationFn: () => api.post("/embroidery/sync"),
    onSettled: () => { qc.invalidateQueries({ queryKey: ["embMeta"] }); qc.invalidateQueries({ queryKey: ["embOrders"] }); },
  });
  // both sync on their own on the server; "Sync now" only runs them at once
  const part = (name: string, s: SyncInfo, every: string) => {
    const at = s.last ? new Date(s.last.at).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" }) : "";
    return !s.configured ? <span className="emb-sync off">{name}: not connected</span>
      : s.last?.error ? <span className="emb-sync err" title={s.last.error}>{name}: error at {at}</span>
        : <span className="emb-sync" title={`Syncs automatically every ${every}`}>{name}: {s.last ? `${at} (${ago(s.last.at)})` : "starting…"}</span>;
  };
  return (
    <div className="emb-syncs">
      <span className="emb-sync off">Auto-sync: ShipStation every 3 min, Dropbox every 1 min ·</span>
      {part("ShipStation", meta.sync.shipstation, "3 minutes")}
      {meta.sync.dropbox.configured && part("Dropbox", meta.sync.dropbox, "minute")}
      <button className="emb-btn" disabled={sync.isPending} onClick={() => sync.mutate()}>{sync.isPending ? "Syncing…" : "↻ Sync now"}</button>
    </div>
  );
}

// ── Orders ──────────────────────────────────────────────────────────────────
function OrdersTab({ kind, meta }: { kind: Kind; meta?: Meta }) {
  const qc = useQueryClient();
  const columns = KIND_COLUMNS[kind];
  const views = KIND_VIEWS[kind];
  const [view, setView] = useState("todo");
  const [shop, setShop] = useState("");
  const [search, setSearch] = useState("");
  const [q, setQ] = useState("");
  const [page, setPage] = useState(1);
  const [open, setOpen] = useState<string | null>(null);
  // column-header sort; "" = the list's own order (oldest first for To do, newest otherwise)
  const [sort, setSort] = useState("");
  const [dir, setDir] = useState<"asc" | "desc">("asc");
  // tracking statuses picked in the summary bar (filters the list; "Mark PRINTED" acts on them)
  const [trackSel, setTrackSel] = useState<string[]>([]);
  useEffect(() => { const t = setTimeout(() => { setQ(search.trim()); setPage(1); }, 300); return () => clearTimeout(t); }, [search]);
  useEffect(() => { setTrackSel([]); }, [kind, view]);
  const track = trackSel.join(",");

  const key = ["embOrders", kind, view, shop, q, page, sort, dir, track];
  const orders = useQuery({
    queryKey: key,
    queryFn: () => api.get<{ orders: EmbOrder[]; total: number; pageSize: number }>(`/embroidery/orders${qs({ kind, view, shop, q, page, sort, dir: sort ? dir : "", track })}`),
    refetchInterval: 30_000, placeholderData: keepPreviousData,
  });
  // "Check tracking": one run over the labelled orders of this list; progress polled while it runs
  const listParams = { kind, view, shop, q };
  const trackQ = useQuery({
    queryKey: ["embTrack", kind, view, shop, q],
    queryFn: () => api.get<TrackStatus>(`/embroidery/tracking/status${qs(listParams)}`),
    refetchInterval: (query) => (query.state.data?.job.running ? 2000 : 30_000),
  });
  const wasRunning = useRef(false);
  useEffect(() => {
    const running = !!trackQ.data?.job.running;
    if (wasRunning.current && !running) { qc.invalidateQueries({ queryKey: ["embOrders"] }); qc.invalidateQueries({ queryKey: ["embTrack"] }); }
    wasRunning.current = running;
  }, [trackQ.data?.job.running, qc]);
  const check = useMutation({
    mutationFn: () => api.post<{ job: TrackJob }>("/embroidery/tracking/check", listParams),
    onSettled: () => qc.invalidateQueries({ queryKey: ["embTrack"] }),
  });
  const markPrinted = useMutation({
    mutationFn: () => api.post<{ marked: number }>("/embroidery/tracking/mark-printed", { ...listParams, track }),
    onSuccess: () => { setTrackSel([]); qc.invalidateQueries({ queryKey: ["embOrders"] }); qc.invalidateQueries({ queryKey: ["embMeta"] }); qc.invalidateQueries({ queryKey: ["embTrack"] }); },
  });
  const patch = useMutation({
    mutationFn: (b: { id: string; field: string; value: string | null }) =>
      api.patch<{ order: EmbOrder }>(`/embroidery/orders/${b.id}`, { kind, field: b.field, value: b.value }),
    onSuccess: (r) => {
      qc.setQueryData(key, (d: { orders: EmbOrder[] } | undefined) => d && { ...d, orders: d.orders.map((o) => (o.id === r.order.id ? r.order : o)) });
      // a change can move the order out of this list (CANCELED, PRINTED, READY DESIGN)
      qc.invalidateQueries({ queryKey: ["embOrders"] });
      qc.invalidateQueries({ queryKey: ["embMeta"] });
    },
  });
  const addOption = useMutation({
    mutationFn: (b: { column: string; value: string }) => api.post("/embroidery/options", { kind, ...b }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["embMeta"] }),
  });
  // an order the sync skipped: pull it by number, then show it in "All"
  const importOrder = useMutation({
    mutationFn: (orderNumber: string) => api.post<{ found: boolean; orderNumber: string }>("/embroidery/import", { orderNumber }),
    onSuccess: (r) => {
      if (!r.found) return;
      setView("all"); setPage(1);
      qc.invalidateQueries({ queryKey: ["embOrders"] });
      qc.invalidateQueries({ queryKey: ["embMeta"] });
    },
  });

  const opts = (c: string) => (meta?.options ?? []).filter((o) => o.column === c);
  const set = (o: EmbOrder, field: string, value: string | null) => patch.mutate({ id: o.id, field, value });
  const pick = (o: EmbOrder, c: string) => (
    <PillSelect value={val(o, c)} options={opts(c)} onChange={(v) => set(o, c, v)}
      onAdd={async (v) => { await addOption.mutateAsync({ column: c, value: v }); set(o, c, v); }} />
  );
  const rows = orders.data?.orders ?? [];
  const total = orders.data?.total ?? 0;
  const pages = Math.max(1, Math.ceil(total / (orders.data?.pageSize ?? 200)));
  const nCols = 3 + columns.length;

  // click a header: sort ascending; click again: descending; a third click goes back to the list's own order
  const clickSort = (k: string) => {
    setPage(1);
    if (sort !== k) { setSort(k); setDir("asc"); }
    else if (dir === "asc") setDir("desc");
    else setSort("");
  };
  const sortable = (c: ColDef) => c.type !== "text" && (c.type === "builtin" || REAL_COLUMNS.has(c.key));
  const Th = ({ k, children, plain }: { k: string; children: string; plain?: boolean }) => plain
    ? <th>{children}</th>
    : (
      <th className={`emb-sortable ${sort === k ? "on" : ""}`} onClick={() => clickSort(k)} title="Click to sort">
        {children}<span className="emb-arrow">{sort === k ? (dir === "asc" ? "▲" : "▼") : "⇅"}</span>
      </th>
    );

  const cell = (o: EmbOrder, c: ColDef) => {
    if (c.type === "select") {
      const title = c.key === "printStatus" && o.printStatus === "PRINTED" && o.printedBy ? `${o.printedBy} · ${stamp(o.printedAt)}` : undefined;
      return <td key={c.key} title={title}>{pick(o, c.key)}</td>;
    }
    if (c.type === "text") return <td key={c.key} className="emb-textcell"><TextCell value={val(o, c.key)} onSave={(v) => set(o, c.key, v)} /></td>;
    switch (c.key) {
      case "product": return <td key={c.key}><span className="emb-product">{o.products}</span></td>;
      case "printDate": return <td key={c.key} className="emb-nowrap">{o.printedAt ? day(o.printedAt) : <span className="emb-dim">—</span>}</td>;
      case "design": return (
        <td key={c.key}>
          {o.designs.length ? o.designs.map((d) => (
            <a key={d.id} className="emb-design" href={designUrl(d.id)} target="_blank" rel="noreferrer" title={d.name}>📎 {d.name}</a>
          )) : <span className="emb-dim">—</span>}
        </td>
      );
      case "tracking": {
        if (!o.trackStatus) return <td key={c.key}><span className="emb-dim">—</span></td>;
        const t = trackOf(o.trackStatus);
        const title = [t.title, o.trackEvent ? `${o.trackEvent}${o.trackEventAt ? ` · ${stamp(o.trackEventAt)}` : ""}` : o.trackDesc,
          o.trackingNumber ? `${(o.carrier ?? "").replace(/_/g, " ").toUpperCase()} ${o.trackingNumber}` : null,
          o.trackCheckedAt ? `Checked ${stamp(o.trackCheckedAt)}` : null].filter(Boolean).join("\n");
        return (
          <td key={c.key} className="emb-nowrap" title={title}>
            <span className={`emb-track ${t.cls}`}>{t.label}</span>
            {o.trackEventAt && <span className="emb-track-at">{day(o.trackEventAt)}</span>}
          </td>
        );
      }
      case "label": {
        const late = o.shipByDate && o.ssStatus === "awaiting_shipment" && new Date(o.shipByDate) < new Date();
        return (
          <td key={c.key} className="emb-nowrap">
            {o.ssStatus === "shipped" ? <span className="emb-tag yes" title={`Label created ${day(o.shippedAt)}`}>YES</span>
              : o.ssStatus === "cancelled" ? <span className="emb-tag no">CANCELED</span>
                : o.shipByDate ? <span className={`emb-shipby ${late ? "late" : ""}`}>by {day(o.shipByDate)}</span> : null}
          </td>
        );
      }
      default: return <td key={c.key} />;
    }
  };

  return (
    <div className="emb-orders">
      <div className="emb-toolbar">
        <div className="emb-filters">
          {views.map((k) => (
            <button key={k} title={VIEW_DEFS[k].title} className={`emb-filter ${view === k ? "on" : ""}`} onClick={() => { setView(k); setPage(1); }}>
              {VIEW_DEFS[k].label}
              {(k === "todo" || k === "nolabel") && meta ? <span>{meta.counts[k]}</span> : null}
            </button>
          ))}
        </div>
        <div className="emb-actions">
          <select className="emb-input" value={shop} onChange={(e) => { setShop(e.target.value); setPage(1); }}>
            <option value="">All shops</option>
            {(meta?.shops ?? []).map((s) => <option key={s}>{s}</option>)}
          </select>
          <input className="emb-input emb-search" placeholder="Order no, customer, product, tracking…" value={search} onChange={(e) => setSearch(e.target.value)} />
          <button className="emb-btn" disabled={!meta?.tracking.configured || !!trackQ.data?.job.running || check.isPending}
            title={meta && !meta.tracking.configured ? "ShipStation v2 API key is not set on the server (SS_V2_API_KEY)"
              : "Ask the carrier where every labelled order of this list is (Delivered, In transit, Accepted, Not in system…)"}
            onClick={() => check.mutate()}>
            {trackQ.data?.job.running ? `Checking ${trackQ.data.job.done}/${trackQ.data.job.total}…` : "📦 Check tracking"}
          </button>
        </div>
      </div>
      {trackQ.data && (trackQ.data.job.running || trackQ.data.checkedAt || check.isError) && (
        <div className="emb-trackbar">
          {trackQ.data.job.running ? (
            <span className="emb-dim">
              Checking tracking… {trackQ.data.job.done} of {trackQ.data.job.total}
              <progress className="emb-progress" max={trackQ.data.job.total || 1} value={trackQ.data.job.done} />
            </span>
          ) : (
            <>
              <span className="emb-dim" title="Click a status to see only those orders; pick several, then mark them PRINTED at once">
                Tracking{trackQ.data.checkedAt ? ` · checked ${stamp(trackQ.data.checkedAt)}` : ""}:
              </span>
              {TRACK_ORDER.filter((k) => trackQ.data!.summary[k]).map((k) => {
                const t = trackOf(k); const on = trackSel.includes(k);
                return (
                  <button key={k} className={`emb-track-chip ${t.cls} ${on ? "on" : ""}`} title={t.title}
                    onClick={() => { setPage(1); setTrackSel(on ? trackSel.filter((x) => x !== k) : [...trackSel, k]); }}>
                    {t.label} <b>{trackQ.data!.summary[k]}</b>
                  </button>
                );
              })}
              {trackQ.data.total - Object.values(trackQ.data.summary).reduce((a, b) => a + b, 0) > 0 && (
                <span className="emb-dim">{trackQ.data.total - Object.values(trackQ.data.summary).reduce((a, b) => a + b, 0)} not checked</span>
              )}
              {trackSel.length > 0 && view !== "printed" && view !== "cancelled" && (
                <button className="emb-btn emb-btn-primary" disabled={markPrinted.isPending || total === 0}
                  title="Every order shown below (the picked statuses) becomes PRINTED"
                  onClick={() => { if (window.confirm(`Mark ${total} order${total === 1 ? "" : "s"} (${trackSel.map((k) => trackOf(k).label).join(", ")}) as PRINTED?`)) markPrinted.mutate(); }}>
                  {markPrinted.isPending ? "Marking…" : `✓ Mark ${total} as PRINTED`}
                </button>
              )}
              {markPrinted.data && !trackSel.length && <span className="emb-dim">{markPrinted.data.marked} marked PRINTED</span>}
              {trackQ.data.job.error && <span className="emb-sync err" title={trackQ.data.job.error}>Last check failed</span>}
              {check.isError && <span className="emb-sync err">{(check.error as Error).message}</span>}
            </>
          )}
        </div>
      )}

      {meta?.listFrom && !q && (
        <div className="emb-listfrom" title="Orders bought before this day were tracked elsewhere. Type an order number in the search box to find one.">
          This page lists orders from {new Date(meta.listFrom).toLocaleDateString("en-US", { timeZone: "America/Chicago", month: "short", day: "numeric", year: "numeric" })} on. Older ones: search by order number.
        </div>
      )}
      <div className="emb-table-wrap">
        <table className="emb-table">
          <thead>
            <tr>
              <Th k="date">Date</Th><Th k="order">Order no</Th><Th k="shop">Shop name</Th>
              {columns.map((c) => <Th key={c.key} k={c.key} plain={!sortable(c)}>{c.label}</Th>)}
            </tr>
          </thead>
          <tbody>
            {rows.map((o) => {
              const isOpen = open === o.id;
              return [
                <tr key={o.id} className={`emb-row ${isOpen ? "open" : ""}`}>
                  <td className="emb-nowrap">{day(o.orderDate)}</td>
                  <td className="emb-nowrap">
                    <button className="emb-link emb-ono" onClick={() => setOpen(isOpen ? null : o.id)} title="Show items and personalization">
                      <span className="emb-caret">{isOpen ? "▾" : "▸"}</span>{o.orderNumber}
                    </button>
                    {o.note && <span className="emb-notedot" title={o.note}>●</span>}
                    {meta && (
                      <a className="emb-sslink" title="Open in ShipStation" target="_blank" rel="noreferrer"
                        href={`${meta.ssWebUrl}/orders/all-orders-search-result?quickSearch=${encodeURIComponent(o.orderNumber)}`}>↗</a>
                    )}
                    {o.copies > 1 && <span className="emb-resend" title={`This order number has ${o.copies} records in ShipStation: the product was sent again with a new label (or will be)`}>↻ Resend</span>}
                    {o.kinds.length > 1 && <span className="emb-multi" title={`Also: ${o.kinds.filter((k) => k !== kind).map((k) => KIND_LABEL[k as Kind] ?? k).join(", ")}`}>+{o.kinds.length - 1}</span>}
                  </td>
                  <td><span className="emb-shop">{o.shopName ?? "—"}</span></td>
                  {columns.map((c) => cell(o, c))}
                </tr>,
                isOpen && (
                  <tr key={`${o.id}-d`} className="emb-detail-row">
                    <td colSpan={nCols}><OrderDetail o={o} onNote={(v) => patch.mutate({ id: o.id, field: "note", value: v })} /></td>
                  </tr>
                ),
              ];
            })}
            {!orders.isLoading && rows.length === 0 && (
              <tr><td colSpan={nCols} className="emb-empty">
                {q || shop ? "No order matches." : view === "todo" ? "Nothing to do 🎉" : "No orders here."}
                {/^\d{6,}$/.test(q) && (
                  <div className="emb-import">
                    {importOrder.data?.orderNumber === q && !importOrder.data.found
                      ? "ShipStation has no order with this number."
                      : <button className="emb-btn" disabled={importOrder.isPending} onClick={() => importOrder.mutate(q)}>
                          {importOrder.isPending ? "Looking up…" : `Import ${q} from ShipStation`}
                        </button>}
                  </div>
                )}
              </td></tr>
            )}
          </tbody>
        </table>
      </div>
      <div className="emb-pager">
        <span>{total} orders{pages > 1 ? ` · page ${page}/${pages}` : ""}</span>
        {pages > 1 && <>
          <button className="emb-btn" disabled={page <= 1} onClick={() => setPage(page - 1)}>Prev</button>
          <button className="emb-btn" disabled={page >= pages} onClick={() => setPage(page + 1)}>Next</button>
        </>}
      </div>
    </div>
  );
}

/** Free-text cell: click to edit, saves on blur / Enter, Esc cancels. */
function TextCell({ value, onSave }: { value: string | null; onSave: (v: string | null) => void }) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(value ?? "");
  useEffect(() => { if (!editing) setDraft(value ?? ""); }, [value, editing]);
  if (!editing) {
    return (
      <button className={`emb-text ${value ? "" : "empty"}`} title={value ?? "Click to write"} onClick={() => setEditing(true)}>
        {value || "—"}
      </button>
    );
  }
  const save = () => { setEditing(false); if (draft.trim() !== (value ?? "")) onSave(draft.trim() || null); };
  return (
    <textarea className="emb-text-edit" autoFocus value={draft} rows={2} onChange={(e) => setDraft(e.target.value)} onBlur={save}
      onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); save(); } if (e.key === "Escape") { setDraft(value ?? ""); setEditing(false); } }} />
  );
}

function OrderDetail({ o, onNote }: { o: EmbOrder; onNote: (v: string | null) => void }) {
  const [note, setNote] = useState(o.note ?? "");
  return (
    <div className="emb-detail">
      <div className="emb-items">
        {o.items.map((it, i) => (
          <div key={i} className="emb-item">
            {it.imageUrl && <img src={it.imageUrl} alt="" loading="lazy" />}
            <div>
              <div className="emb-item-name">{it.quantity > 1 && <b>{it.quantity}× </b>}{it.name}</div>
              <div className="emb-dim">{it.sku ? `SKU ${it.sku}` : ""}{it.kind ? ` · ${KIND_LABEL[it.kind as Kind] ?? it.kind}` : ""}</div>
              <dl className="emb-opts">
                {it.options.map((p, j) => <div key={j}><dt>{p.name}</dt><dd>{p.value}</dd></div>)}
              </dl>
            </div>
          </div>
        ))}
      </div>
      <div className="emb-side">
        <div><span className="emb-dim">Customer</span> {o.customerName ?? "—"}</div>
        {o.printedBy && <div><span className="emb-dim">Printed</span> {o.printedBy} · {stamp(o.printedAt)}</div>}
        <label className="emb-dim" htmlFor={`note-${o.id}`}>Note</label>
        <textarea id={`note-${o.id}`} className="emb-note" value={note} rows={3} onChange={(e) => setNote(e.target.value)}
          onBlur={() => { if (note.trim() !== (o.note ?? "")) onNote(note.trim() || null); }} />
      </div>
    </div>
  );
}

const ADD = "__add__";
function PillSelect({ value, options, onChange, onAdd }: {
  value: string | null; options: Option[]; onChange: (v: string | null) => void; onAdd: (v: string) => Promise<void>;
}) {
  const opt = options.find((o) => o.value === value);
  const style = opt ? { background: opt.color, color: ink(opt.color), borderColor: opt.color } : undefined;
  return (
    <select className={`emb-pill ${value ? "set" : ""}`} style={style} value={value ?? ""}
      onChange={(e) => {
        const v = e.target.value;
        if (v === ADD) {
          const nv = window.prompt("New choice")?.trim().toUpperCase();
          if (nv) onAdd(nv);
          return;
        }
        onChange(v || null);
      }}>
      <option value="" />
      {options.map((o) => <option key={o.id} value={o.value}>{o.value}</option>)}
      {value && !opt && <option value={value}>{value}</option>}
      <option value={ADD}>+ Add choice…</option>
    </select>
  );
}

// ── Scan ────────────────────────────────────────────────────────────────────
interface ScanResult { result: "printed" | "already" | "cancelled" | "unknown"; code: string; order?: EmbOrder; at: number }

let audio: AudioContext | null = null;
function beep(ok: boolean) {
  try {
    audio ??= new AudioContext();
    const o = audio.createOscillator(); const g = audio.createGain();
    o.frequency.value = ok ? 880 : 220; o.type = ok ? "sine" : "square";
    g.gain.value = 0.15; o.connect(g); g.connect(audio.destination);
    o.start(); o.stop(audio.currentTime + (ok ? 0.12 : 0.4));
  } catch { /* no sound */ }
}

/** The Etsy page(s) an order is on ("Laser"); an order of no page says so. */
const kindNames = (o: EmbOrder) => o.kinds.map((k) => KIND_LABEL[k as Kind]).filter(Boolean).join(" + ") || "no page";

function ScanTab() {
  const qc = useQueryClient();
  const input = useRef<HTMLInputElement>(null);
  const [code, setCode] = useState("");
  const [log, setLog] = useState<ScanResult[]>([]);
  const [err, setErr] = useState("");
  const scan = useMutation({
    mutationFn: (c: string) => api.post<Omit<ScanResult, "at">>("/embroidery/scan", { code: c }),
    onSuccess: (r) => {
      setErr("");
      beep(r.result === "printed");
      setLog((l) => [{ ...r, at: Date.now() }, ...l].slice(0, 30));
      qc.invalidateQueries({ queryKey: ["embOrders"] }); qc.invalidateQueries({ queryKey: ["embMeta"] });
    },
    onError: (e) => { beep(false); setErr((e as Error).message); },
  });
  // keep the cursor in the box so the scanner always types here
  useEffect(() => {
    const t = setInterval(() => { if (document.activeElement !== input.current && !document.querySelector(".emb-overlay")) input.current?.focus(); }, 1000);
    input.current?.focus();
    return () => clearInterval(t);
  }, []);
  const last = log[0];
  const MSG = {
    printed: ["ok", "Marked PRINTED"], already: ["warn", "Already printed"],
    cancelled: ["warn", "Marked PRINTED — but this order is CANCELLED in ShipStation"], unknown: ["err", "Not a known Etsy order"],
  } as const;
  return (
    <div className="emb-scan">
      <form onSubmit={(e) => { e.preventDefault(); const c = code.trim(); if (c) scan.mutate(c); setCode(""); }}>
        <input ref={input} className="emb-scan-input" value={code} onChange={(e) => setCode(e.target.value)}
          placeholder="Scan the packing slip barcode…" autoComplete="off" />
      </form>
      {err && <div className="emb-flash err">{err}</div>}
      {last && (
        <div className={`emb-flash ${MSG[last.result][0]}`}>
          <b>{MSG[last.result][1]}</b> · {last.code}
          {last.order && <> · {kindNames(last.order)} · {last.order.shopName} · {last.order.products}
            {last.result === "already" && last.order.printedBy && <> · by {last.order.printedBy} {stamp(last.order.printedAt)}</>}</>}
        </div>
      )}
      {log.length > 0 && (
        <table className="emb-table emb-scanlog">
          <thead><tr><th>Time</th><th>Code</th><th>Result</th><th>Page</th><th>Shop</th><th>Product</th></tr></thead>
          <tbody>
            {log.map((r) => (
              <tr key={r.at}>
                <td>{new Date(r.at).toLocaleTimeString()}</td><td>{r.code}</td>
                <td><span className={`emb-res ${MSG[r.result][0]}`}>{MSG[r.result][1]}</span></td>
                <td>{r.order ? kindNames(r.order) : ""}</td><td>{r.order?.shopName ?? ""}</td><td>{r.order?.products ?? ""}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}

// ── Dropdown lists (per kind) ───────────────────────────────────────────────
function ListsEditor({ kind, options, onClose }: { kind: Kind; options: Option[]; onClose: () => void }) {
  const qc = useQueryClient();
  const done = () => qc.invalidateQueries({ queryKey: ["embMeta"] });
  // no colour sent: the server picks one the column doesn't use yet
  const add = useMutation({ mutationFn: (b: { column: string; value: string }) => api.post("/embroidery/options", { kind, ...b }), onSuccess: done });
  const color = useMutation({ mutationFn: (b: { id: string; color: string }) => api.patch(`/embroidery/options/${b.id}`, { color: b.color }), onSuccess: done });
  const del = useMutation({ mutationFn: (id: string) => api.del(`/embroidery/options/${id}`), onSuccess: done });
  const [draft, setDraft] = useState<Record<string, string>>({});
  const selects = KIND_COLUMNS[kind].filter((c) => c.type === "select");
  return (
    <div className="emb-overlay" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="emb-modal">
        <div className="emb-modal-h"><b>{KIND_LABEL[kind]} · dropdown choices</b><button className="emb-btn" onClick={onClose}>Close</button></div>
        <div className="emb-lists">
          {selects.map((c) => (
            <div key={c.key} className="emb-list">
              <h4>{c.label}</h4>
              {options.filter((o) => o.column === c.key).map((o) => (
                <div key={o.id} className="emb-list-row">
                  <input type="color" value={o.color} onChange={(e) => color.mutate({ id: o.id, color: e.target.value })} />
                  <span className="emb-pill set" style={{ background: o.color, color: ink(o.color), borderColor: o.color }}>{o.value}</span>
                  <button className="emb-link danger" onClick={() => del.mutate(o.id)}>Remove</button>
                </div>
              ))}
              <form className="emb-list-row" onSubmit={(e) => {
                e.preventDefault();
                const v = (draft[c.key] ?? "").trim().toUpperCase();
                if (v) add.mutate({ column: c.key, value: v });
                setDraft({ ...draft, [c.key]: "" });
              }}>
                <input className="emb-input" placeholder="New choice" value={draft[c.key] ?? ""} onChange={(e) => setDraft({ ...draft, [c.key]: e.target.value })} />
                <button className="emb-btn">Add</button>
              </form>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

// ── Work-type rules ─────────────────────────────────────────────────────────
const RULE_KINDS = ["EMBROIDERY", "CUSTOM_DTF", "LASER", "APPAREL", "DTF_TRANSFER"] as const;
const RULE_KIND_LABEL: Record<string, string> = { ...KIND_LABEL, DTF_TRANSFER: "DTF transfer (not tracked here)" };
function RulesEditor({ onClose }: { onClose: () => void }) {
  const qc = useQueryClient();
  const rules = useQuery({ queryKey: ["embRules"], queryFn: () => api.get<{ rules: Rule[] }>("/embroidery/rules") });
  const done = () => qc.invalidateQueries({ queryKey: ["embRules"] });
  const add = useMutation({ mutationFn: (b: { kind: string; field: string; pattern: string }) => api.post("/embroidery/rules", b), onSuccess: done });
  const del = useMutation({ mutationFn: (id: string) => api.del(`/embroidery/rules/${id}`), onSuccess: done });
  const reclassify = useMutation({
    mutationFn: () => api.post<{ changed: number }>("/embroidery/reclassify"),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ["embOrders"] }); qc.invalidateQueries({ queryKey: ["embMeta"] }); },
  });
  const [draft, setDraft] = useState({ kind: "CUSTOM_DTF", field: "sku", pattern: "" });
  return (
    <div className="emb-overlay" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="emb-modal">
        <div className="emb-modal-h"><b>Work-type rules</b><button className="emb-btn" onClick={onClose}>Close</button></div>
        <p className="emb-dim emb-rules-help">
          Each order item is checked against these rules from top to bottom; the first match decides its work type. "SKU" looks at the
          product code, "Name" at the listing title; a pattern is text (or a regular expression) matched without regard to case.
          After editing, press <b>Apply to all orders</b> to re-sort what is already here.
        </p>
        <table className="emb-table emb-rules">
          <thead><tr><th>#</th><th>Work type</th><th>Looks at</th><th>Pattern</th><th /></tr></thead>
          <tbody>
            {(rules.data?.rules ?? []).map((r, i) => (
              <tr key={r.id}>
                <td className="emb-dim">{i + 1}</td>
                <td><b>{RULE_KIND_LABEL[r.kind] ?? r.kind}</b></td>
                <td>{r.field === "sku" ? "SKU" : "Name"}</td>
                <td><code>{r.pattern}</code></td>
                <td><button className="emb-link danger" onClick={() => del.mutate(r.id)}>Remove</button></td>
              </tr>
            ))}
            <tr>
              <td className="emb-dim">+</td>
              <td>
                <select className="emb-input" value={draft.kind} onChange={(e) => setDraft({ ...draft, kind: e.target.value })}>
                  {RULE_KINDS.map((k) => <option key={k} value={k}>{RULE_KIND_LABEL[k]}</option>)}
                </select>
              </td>
              <td>
                <select className="emb-input" value={draft.field} onChange={(e) => setDraft({ ...draft, field: e.target.value })}>
                  <option value="sku">SKU</option><option value="name">Name</option>
                </select>
              </td>
              <td><input className="emb-input emb-rule-pattern" placeholder="e.g. MSJ  or  tumbler|coaster" value={draft.pattern} onChange={(e) => setDraft({ ...draft, pattern: e.target.value })} /></td>
              <td><button className="emb-btn" disabled={!draft.pattern.trim() || add.isPending} onClick={() => { add.mutate({ ...draft, pattern: draft.pattern.trim() }); setDraft({ ...draft, pattern: "" }); }}>Add</button></td>
            </tr>
          </tbody>
        </table>
        <div className="emb-rules-foot">
          <button className="emb-btn" disabled={reclassify.isPending} onClick={() => reclassify.mutate()}>
            {reclassify.isPending ? "Applying…" : "Apply to all orders"}
          </button>
          {reclassify.data && <span className="emb-dim">{reclassify.data.changed} orders moved</span>}
        </div>
      </div>
    </div>
  );
}
