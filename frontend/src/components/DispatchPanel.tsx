import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../api/client";

// Dispatch (docs/routing-plan.md, stage S): the page of the person who watches every print
// center. Per center: what waits in its Dropbox folders (not taken by any machine yet) and
// what each of its machines has open (taken, not printed) — both from DTF Monitor, read
// only. "Find an order": type an order number, see where its files are, send the whole
// order to another print center (the server refuses when a sheet is already on a machine).
interface Stat { files: number; orders: number; inches: number; urgent: number; rush: number; locked: number; oldest: string | null }
interface Folder extends Stat { type: string; path: string }
interface NamedFolder extends Stat { name: string; path: string }
interface Bucket { rows: number; inches: number }
interface Machine { name: string; type: string; online: boolean; operator: string; downloaded: Bucket; ripped: Bucket; printedToday: Bucket; oldestOpen: string | null }
interface Office { office: string; folders: Folder[]; machines: Machine[] }
interface Resp { status: string; now: string; distribution: boolean; offices: Office[]; otherFolders: NamedFolder[]; otherMachines: Machine[] }

const TYPE_ORDER = ["SHIPPING", "PICKUP", "UV", "GLITTER", "GLOW"];
const n = (x: number) => Math.round(x).toLocaleString("en-US");
const age = (iso: string | null) => {
  if (!iso) return "";
  const m = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 60000));
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  return h < 48 ? `${h} h` : `${Math.floor(h / 24)} d`;
};
const sum = <T,>(xs: T[], f: (x: T) => number) => xs.reduce((a, x) => a + f(x), 0);
const oldestOf = (xs: (string | null)[]) => xs.filter((x): x is string => !!x).sort()[0] ?? null;

function MachineRows({ machines }: { machines: Machine[] }) {
  if (machines.length === 0) return <div className="dp-none">No machine on the new agent here.</div>;
  return (
    <table className="dp-table">
      <thead><tr><th>Machine</th><th title="Taken, not RIP'd yet">Downloaded</th><th title="RIP'd, not through the oven yet">RIP'd</th><th>Oldest open</th><th>Printed today</th></tr></thead>
      <tbody>
        {machines.map((m) => (
          <tr key={m.name} className={m.online ? "" : "dp-off"}>
            <td><span className={`dp-dot ${m.online ? "on" : ""}`} title={m.online ? "online" : "offline"} /><b className="fq-name">{m.name}</b>{m.operator && <small> {m.operator}</small>}</td>
            <td>{m.downloaded.rows ? <>{n(m.downloaded.rows)} <small>{n(m.downloaded.inches)}"</small></> : "—"}</td>
            <td>{m.ripped.rows ? <>{n(m.ripped.rows)} <small>{n(m.ripped.inches)}"</small></> : "—"}</td>
            <td>{m.oldestOpen ? age(m.oldestOpen) : "—"}</td>
            <td>{m.printedToday.rows ? <>{n(m.printedToday.rows)} <small>{n(m.printedToday.inches)}"</small></> : "—"}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function OfficeCard({ o }: { o: Office }) {
  const folders = [...o.folders].sort((a, b) => TYPE_ORDER.indexOf(a.type) - TYPE_ORDER.indexOf(b.type));
  const wFiles = sum(folders, (f) => f.files), wInch = sum(folders, (f) => f.inches), wOrders = sum(folders, (f) => f.orders);
  const urgent = sum(folders, (f) => f.urgent + f.rush);
  const openRows = sum(o.machines, (m) => m.downloaded.rows + m.ripped.rows), openInch = sum(o.machines, (m) => m.downloaded.inches + m.ripped.inches);
  const oldest = oldestOf(folders.map((f) => f.oldest));
  return (
    <section className="fq-machine dp-office">
      <div className="fq-mh">
        <b className="dp-name">{o.office}</b>
        <span className="fq-op">{o.machines.filter((m) => m.online).length} of {o.machines.length} machines online</span>
        <span className="fq-cnt"><i title="Waiting in the folders, not taken yet">⏳ {n(wInch)}"</i><i title="On the machines, not printed yet">🖨 {n(openInch)}"</i></span>
      </div>
      <div className="dp-body">
        <div className="dp-h">Waiting in the folders <span>{n(wFiles)} files · {n(wOrders)} orders · {n(wInch)}"{urgent > 0 && <em className="fq-urg">{urgent} urgent</em>}{oldest && <small> · oldest {age(oldest)}</small>}</span></div>
        <div className="dp-types">
          {folders.map((f) => (
            <div key={f.type} className={`dp-type ${f.files ? "" : "zero"}`} title={f.path}>
              <span>{f.type}</span>
              <b>{n(f.files)}</b>
              <small>{f.files ? `${n(f.inches)}"${f.oldest ? ` · ${age(f.oldest)}` : ""}` : "empty"}</small>
              {f.urgent + f.rush > 0 && <em className="fq-urg">{f.urgent + f.rush}</em>}
            </div>
          ))}
        </div>
        <div className="dp-h">On the machines <span>{n(openRows)} sheets · {n(openInch)}"</span></div>
        <MachineRows machines={o.machines} />
      </div>
    </section>
  );
}

// ── Find an order and send it to another print center ──
interface WaitingFile { name: string; path: string; office: string | null; type: string | null; folder: string; part: number; total: number; inches: number; claimedBy?: { machine: string; operator: string } | null }
interface TakenSheet { id: number; name: string; machine: string; operator: string; office: string | null; state: "downloaded" | "ripped" | "printed"; at: string; part: number; total: number; inches: number }
interface FoundOrder {
  id: string; orderName: string; storeCode: string; isPickup: boolean; shippingMethod: string | null; shipState: string | null; shipZip: string | null;
  status: string; printStatus: string | null; urgent: boolean; rush: boolean; inches: number; garment: boolean;
  center: string | null; centerByRules: string | null; centerWhy: string; group: string | null;
  moved: { by: string | null; at: string | null; from: string | null; to: string; note: string } | null;
  prices: Record<string, number | null>; waiting: WaitingFile[]; taken: TakenSheet[]; filesError: string | null; cannotMove: string | null;
}
interface FindResp { orders: FoundOrder[]; centers: { name: string; group: string }[]; clock: Record<string, { time: string; today: string; productionDay: string | null }>; canMove: boolean; moveBlock: string | null }
interface MoveResp { orderName: string; from: string | null; to: string; files: number; released: number }

const GROUP_NAME: Record<string, string> = { TEXAS: "Texas", DETROIT: "Detroit", NASHVILLE: "Nashville" };
const money = (x: number) => `$${x.toFixed(2)}`;
const dayName = (iso: string) => new Date(`${iso}T12:00:00`).toLocaleDateString("en-US", { weekday: "short", day: "numeric", month: "short" });
const sheet = (f: { part: number; total: number; inches: number }) => `(${f.part}-${f.total})${f.inches ? ` ${n(f.inches)}"` : ""}`;
const STATE = { downloaded: "downloaded on", ripped: "RIP'd on", printed: "printed on" } as const;

function FindOrder({ offices }: { offices: Office[] }) {
  const qc = useQueryClient();
  const [text, setText] = useState("");
  const [term, setTerm] = useState("");
  const [pick, setPick] = useState<{ id: string; center: string } | null>(null);
  const [note, setNote] = useState("");
  const [done, setDone] = useState("");
  const [rel, setRel] = useState<{ id: string; sheet: number } | null>(null); // the sheet whose remote release is being confirmed
  const find = useQuery({ queryKey: ["dispatch-find", term], queryFn: () => api.get<FindResp>(`/dispatch/orders?q=${encodeURIComponent(term)}`), enabled: term.length >= 3, refetchInterval: 60000 });
  const refresh = () => { qc.invalidateQueries({ queryKey: ["dispatch-find"] }); qc.invalidateQueries({ queryKey: ["dispatch-load"] }); };
  const move = useMutation({
    mutationFn: (v: { id: string; center: string; note: string; release: boolean }) => api.post<MoveResp>(`/dispatch/orders/${v.id}/move`, { center: v.center, note: v.note, release: v.release }),
    onSuccess: (r) => {
      setDone(`${r.orderName} is now with ${r.to}${r.from ? ` (was ${r.from})` : ""} · ${r.files ? `${r.files} file${r.files > 1 ? "s" : ""} moved to its folders${r.released ? ` (${r.released} taken off a machine)` : ""}` : "no files uploaded yet: they will go there when they arrive"}`);
      setPick(null); setNote(""); refresh(); setTimeout(refresh, 4000); // the files take a moment to arrive
    },
    onError: refresh, // e.g. a sheet went onto a machine since the screen was read: show it
  });
  const release = useMutation({
    mutationFn: (v: { id: string; sheet: number }) => api.post<{ orderName: string; released: number; machines: string }>(`/dispatch/orders/${v.id}/release`, { ids: [v.sheet] }),
    onSuccess: (r) => { setDone(`${r.orderName}: sheet taken off ${r.machines} and put back in its folder`); setRel(null); refresh(); setTimeout(refresh, 3000); },
    onError: refresh,
  });
  const d = find.data;
  const load = (center: string) => {
    const o = offices.find((x) => x.office === center);
    return o ? { waiting: sum(o.folders, (f) => f.inches), open: sum(o.machines, (m) => m.downloaded.inches + m.ripped.inches) } : null;
  };

  // what changes if this order goes to that center — shown before the dispatcher confirms
  const consequences = (o: FoundOrder, center: string): string[] => {
    const out: string[] = [];
    const group = d?.centers.find((c) => c.name === center)?.group || "TEXAS";
    const open = o.taken.filter((t) => t.state !== "printed"), printed = o.taken.filter((t) => t.state === "printed"), locked = o.waiting.filter((w) => w.claimedBy);
    const names = (rows: { machine: string }[]) => [...new Set(rows.map((r) => r.machine))].join(", ");
    if (o.waiting.length + open.length === 0) out.push(printed.length ? "No sheet is waiting: only files uploaded from now on will go there." : `No files uploaded yet: they will go to ${center} when they arrive.`);
    else if (o.waiting.length) out.push(`${o.waiting.length} waiting file${o.waiting.length > 1 ? "s go" : " goes"} to ${center}'s folders.`);
    if (open.length) out.push(`${open.length} sheet${open.length > 1 ? "s are" : " is"} on ${names(open)}${open.some((t) => t.state === "ripped") ? " (already RIP'd there)" : ""}: ${open.length > 1 ? "they are" : "it is"} taken off ${new Set(open.map((t) => t.machine)).size > 1 ? "those machines" : "that machine"} and go${open.length > 1 ? "" : "es"} to ${center} too. Tell the operator not to print ${open.length > 1 ? "them" : "it"}.`);
    if (locked.length) out.push(`${locked.length} file${locked.length > 1 ? "s are" : " is"} locked by ${names(locked.map((w) => ({ machine: w.claimedBy?.machine || "a machine" })))} right now: ${locked.length > 1 ? "they follow" : "it follows"} when the lock clears.`);
    if (printed.length) out.push(`${printed.length} sheet${printed.length > 1 ? "s were" : " was"} already printed on ${names(printed)}: the order is printed in two places and has to be put together for one shipment.`);
    if (o.isPickup) {
      if (center !== o.centerByRules) out.push(`Pickup stays "${o.shippingMethod || "pickup"}" (${o.storeCode}): printed in ${center}, it has to be sent to that store.`);
    } else if (o.group && group !== o.group) {
      const was = o.prices[o.group], will = o.prices[group];
      out.push(`The label is bought from ${GROUP_NAME[group]} instead of ${GROUP_NAME[o.group]}${was != null && will != null ? `: about ${money(will)} instead of ${money(was)} (${will <= was ? `saves ${money(was - will)}` : `costs ${money(will - was)} more`})` : ""}.`);
    } else out.push(`The label origin stays ${GROUP_NAME[group]}.`);
    if (o.garment && center !== o.centerByRules) out.push("This order has a garment; garments are normally printed where the rules put them.");
    const ck = d?.clock[group];
    if (ck && group !== "TEXAS") out.push(`${GROUP_NAME[group]} time is ${ck.time}${ck.productionDay && ck.productionDay !== ck.today ? `: after today's cut-off, it counts for ${dayName(ck.productionDay)}` : ""}.`);
    const l = load(center);
    if (l) out.push(`${center} now: ${n(l.waiting)}" waiting in its folders, ${n(l.open)}" on its machines.`);
    return out;
  };

  return (
    <section className="fq-machine dp-office dp-find">
      <form className="dp-findbar" onSubmit={(e) => { e.preventDefault(); setDone(""); setPick(null); move.reset(); setTerm(text.trim().replace(/^#/, "")); }}>
        <b className="dp-name">Find an order</b>
        <input value={text} onChange={(e) => setText(e.target.value)} placeholder="Order no, e.g. PRO23756" aria-label="Order number" />
        <button type="submit" className="btn-primary" disabled={text.trim().length < 3}>Find</button>
        {term && <button type="button" className="link-btn" onClick={() => { setTerm(""); setText(""); setDone(""); setPick(null); setRel(null); }}>Clear</button>}
        {find.isFetching && <small className="dp-none">Looking…</small>}
      </form>
      {done && <div className="banner dp-ok">{done}</div>}
      {move.isError && <div className="banner error">{(move.error as Error)?.message || "Could not move the order"}</div>}
      {release.isError && <div className="banner error">{(release.error as Error)?.message || "Could not release the sheet"}</div>}
      {find.isError && <div className="banner error">{(find.error as Error)?.message || "Search failed"}</div>}
      {d && term && d.orders.length === 0 && <div className="dp-body dp-none">No order with the number "{term}".</div>}
      {d?.orders.map((o) => {
        const open = o.taken.filter((t) => t.state !== "printed"), printed = o.taken.filter((t) => t.state === "printed");
        const folders = [...new Set(o.waiting.map((w) => w.folder))];
        return (
          <div key={o.id} className="dp-body dp-order">
            <div className="dp-oh">
              <b className="fq-code">{o.orderName}</b>
              {o.rush ? <em className="fq-urg fq-rush">RUSH</em> : o.urgent && <em className="fq-urg">URGENT</em>}
              <span>{o.storeCode}</span>
              <span>{o.isPickup ? `Pickup · ${o.shippingMethod || ""}` : `Shipping${o.shipState ? ` → ${o.shipState}${o.shipZip ? ` ${o.shipZip}` : ""}` : ""}`}</span>
              <span>{o.status === "NEW" ? "not fulfilled" : o.status.toLowerCase()}</span>
              {o.printStatus && <span>{o.printStatus}</span>}
              {o.inches > 0 && <span>{n(o.inches)}"</span>}
              {o.garment && <span>garment</span>}
            </div>
            <div className="dp-now">
              Now with <b>{o.center ?? "no print center"}</b> <small>({o.centerWhy})</small>
              {o.moved && <small> · sent{o.moved.from ? ` from ${o.moved.from}` : ""} by {o.moved.by}{o.moved.at ? `, ${age(o.moved.at)} ago` : ""}{o.moved.note ? ` — ${o.moved.note}` : ""}</small>}
            </div>
            <div className="dp-files">
              {o.filesError && <div className="dp-none">Files unknown: {o.filesError}</div>}
              {!o.filesError && o.waiting.length + o.taken.length === 0 && <div className="dp-none">No files uploaded yet.</div>}
              {folders.map((f) => (
                <div key={f}><span className="dp-tag wait">waiting</span> <b>{f}</b> {o.waiting.filter((w) => w.folder === f).map((w) => <i key={w.path} title={w.name}>{sheet(w)}{w.claimedBy ? ` 🔒 ${w.claimedBy.machine}` : ""}</i>)}</div>
              ))}
              {open.map((t) => (
                <div key={t.id}>
                  <span className="dp-tag open">on a machine</span> <i title={t.name}>{sheet(t)}</i> {STATE[t.state]} <b>{t.machine}</b>{t.office ? ` (${t.office})` : ""}{t.operator ? ` · ${t.operator}` : ""} · {age(t.at)} ago
                  {rel?.id === o.id && rel.sheet === t.id ? (
                    <span className="dp-rel">
                      Take it off {t.machine} and put it back in its folder?{t.state === "ripped" ? " It is already RIP'd there." : ""} Tell the operator not to print it.
                      <button type="button" className="btn-primary" disabled={release.isPending} onClick={() => release.mutate({ id: o.id, sheet: t.id })}>{release.isPending ? "Releasing…" : "Release"}</button>
                      <button type="button" className="link-btn" disabled={release.isPending} onClick={() => setRel(null)}>Cancel</button>
                    </span>
                  ) : <button type="button" className="link-btn dp-relbtn" onClick={() => { setDone(""); release.reset(); setRel({ id: o.id, sheet: t.id }); }}>Release</button>}
                </div>
              ))}
              {printed.length > 0 && <div><span className="dp-tag done">printed</span> {printed.map((t, i) => <i key={i} title={`${t.name} · ${t.machine}`}>{sheet(t)}</i>)} on {[...new Set(printed.map((t) => t.machine))].join(", ")}</div>}
            </div>
            {!d.canMove ? <div className="dp-none">{d.moveBlock}.</div>
              : o.cannotMove ? <div className="dp-none">Cannot be moved: {o.cannotMove}.</div>
                : (
                  <div className="dp-move">
                    <span className="dp-h">Send to</span>
                    {d.centers.map((c) => {
                      const l = load(c.name), price = !o.isPickup ? o.prices[c.group] : null, here = c.name === o.center;
                      return (
                        <button key={c.name} type="button" className={`dp-center ${here ? "here" : ""} ${pick?.id === o.id && pick.center === c.name ? "picked" : ""}`} disabled={here || move.isPending}
                          onClick={() => { setDone(""); move.reset(); setPick({ id: o.id, center: c.name }); }}>
                          <b>{c.name}</b>
                          <small>{here ? "it is here" : `${l ? `${n(l.waiting + l.open)}" open` : ""}${price != null ? `${l ? " · " : ""}label ${money(price)}` : ""}`}</small>
                        </button>
                      );
                    })}
                  </div>
                )}
            {pick?.id === o.id && d.canMove && !o.cannotMove && (
              <div className="dp-confirm">
                <b>Send {o.orderName} to {pick.center}?</b>
                <ul>{consequences(o, pick.center).map((t, i) => <li key={i}>{t}</li>)}</ul>
                <div className="dp-confirm-row">
                  <input value={note} onChange={(e) => setNote(e.target.value)} placeholder="Note (optional)" aria-label="Note" maxLength={200} />
                  <button type="button" className="btn-primary" disabled={move.isPending} onClick={() => move.mutate({ id: o.id, center: pick.center, note, release: open.length > 0 })}>{move.isPending ? "Moving…" : `Send to ${pick.center}`}</button>
                  <button type="button" className="link-btn" disabled={move.isPending} onClick={() => setPick(null)}>Cancel</button>
                </div>
              </div>
            )}
          </div>
        );
      })}
    </section>
  );
}

export default function DispatchPanel() {
  const q = useQuery({ queryKey: ["dispatch-load"], queryFn: () => api.get<Resp>("/dispatch/load"), refetchInterval: 60000 }); // folder listings come from Dropbox: the same pace as the phone's Print Files overview
  const d = q.data;
  const offices = d?.offices || [];
  const waiting = sum(offices, (o) => sum(o.folders, (f) => f.inches)) + sum(d?.otherFolders || [], (f) => f.inches), open = sum(offices, (o) => sum(o.machines, (m) => m.downloaded.inches + m.ripped.inches));
  return (
    <div className="panel floor dispatch">
      <div className="panel-header chase-head">
        <div>
          <h2>Dispatch</h2>
          <div className="chase-sub">Every print center: what waits in its folders and what its machines have open · refreshes every minute.</div>
        </div>
        <div className="chase-counts">
          <span className="chase-pill">⏳ Waiting <b>{n(waiting)}"</b></span>
          <span className="chase-pill">🖨 On machines <b>{n(open)}"</b></span>
          <button type="button" className="link-btn" onClick={() => q.refetch()} disabled={q.isFetching}>{q.isFetching ? "Refreshing…" : "Refresh"}</button>
        </div>
      </div>
      {q.isError && <div className="banner error">{(q.error as Error)?.message || "Failed to load"}</div>}
      {d && !d.distribution && (
        <div className="banner dp-note">File distribution is off: the office folders are not in use yet, so "Waiting in the folders" shows the old store folders below. Machine numbers are live.</div>
      )}
      <FindOrder offices={offices} />
      <div className="fq-grid">
        {offices.map((o) => <OfficeCard key={o.office} o={o} />)}
      </div>
      {d && d.otherFolders.length > 0 && (
        <section className="fq-machine dp-office dp-wide">
          <div className="fq-mh"><b className="dp-name">Folders of the old layout</b><span className="fq-op">still holding files</span></div>
          <div className="dp-body">
            <div className="dp-types">
              {d.otherFolders.map((f) => (
                <div key={f.path} className="dp-type" title={f.path}>
                  <span>{f.name}</span><b>{n(f.files)}</b><small>{n(f.inches)}"{f.oldest ? ` · ${age(f.oldest)}` : ""}</small>
                  {f.urgent + f.rush > 0 && <em className="fq-urg">{f.urgent + f.rush}</em>}
                </div>
              ))}
            </div>
          </div>
        </section>
      )}
      {d && d.otherMachines.length > 0 && (
        <section className="fq-machine dp-office dp-wide">
          <div className="fq-mh"><b className="dp-name">Machines without a warehouse</b><span className="fq-op">assign a warehouse in DTF Monitor to count them in a print center</span></div>
          <div className="dp-body"><MachineRows machines={d.otherMachines} /></div>
        </section>
      )}
    </div>
  );
}
