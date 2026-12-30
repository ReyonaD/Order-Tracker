// Etsy work types and what each one's page shows. The frontend keeps a copy of the column
// lists in components/embroidery/kinds.ts — keep the two in sync.
export const KINDS = ["EMBROIDERY", "CUSTOM_DTF", "LASER", "APPAREL", "DTF_TRANSFER", "OTHER"] as const;
export type Kind = (typeof KINDS)[number];
/** Kinds that have their own page in the Etsy menu. */
export const TAB_KINDS: Kind[] = ["EMBROIDERY", "CUSTOM_DTF", "LASER", "APPAREL"];
export const isKind = (v: unknown): v is Kind => typeof v === "string" && (KINDS as readonly string[]).includes(v);

/** Manual columns that are real columns on EmbOrder; every other manual key lives in `fields` (JSON). */
export const REAL_COLUMNS = new Set(["customerService", "orderStatus", "designStatus", "logoOrText", "preparedBy", "printStatus"]);

export interface ColDef {
  key: string;
  label: string;
  /** select = dropdown with per-kind EmbOption choices; text = free text; builtin = rendered by the page */
  type: "select" | "text" | "builtin";
}
const sel = (key: string, label: string): ColDef => ({ key, label, type: "select" });
const txt = (key: string, label: string): ColDef => ({ key, label, type: "text" });
const bi = (key: string, label: string): ColDef => ({ key, label, type: "builtin" });

// Column order follows each team's sheet. Every page has the same "Print status" column: a
// packing-slip scan sets it to PRINTED, whatever the work type. Builtins: product, design (Dropbox files), label
// (ShipStation label), printDate (printedAt), tracking (carrier status from "Check tracking").
export const KIND_COLUMNS: Record<Kind, ColDef[]> = {
  EMBROIDERY: [
    sel("customerService", "Customer service"), sel("orderStatus", "Order status"), bi("product", "Product"), bi("design", "Design"),
    sel("designStatus", "Design status"), sel("logoOrText", "Logo or text"), sel("printStatus", "Print status"), bi("label", "Label created"), bi("tracking", "Tracking"),
    sel("preparedBy", "Prepared by"),
  ],
  CUSTOM_DTF: [
    txt("info", "Information about the order"), txt("designerNote", "What the designer wrote"), txt("replies", "Replies from messengers"),
    bi("product", "Product"), bi("printDate", "Print date"), sel("csNote", "Customer service note"), sel("printStatus", "Print status"),
    sel("customerService", "Customer service"), sel("preparedBy", "Prepared by"), sel("printedOutBy", "Printed out by"),
    txt("cancelReason", "Reason for cancellation"), bi("label", "Label created"), bi("tracking", "Tracking"),
  ],
  LASER: [
    bi("product", "Product"), bi("design", "Design"), sel("designStatus", "Design status"), sel("printStatus", "Print status"), sel("packStatus", "Packaging"),
    bi("label", "Label created"), bi("tracking", "Tracking"), sel("preparedBy", "Prepared by"), txt("info", "Notes"),
  ],
  APPAREL: [
    bi("product", "Product"), sel("printStatus", "Print status"), sel("packStatus", "Packaging"), bi("label", "Label created"), bi("tracking", "Tracking"),
    sel("preparedBy", "Prepared by"), txt("info", "Notes"),
  ],
  DTF_TRANSFER: [bi("product", "Product"), sel("printStatus", "Print status"), bi("label", "Label created"), bi("tracking", "Tracking")],
  OTHER: [bi("product", "Product"), sel("printStatus", "Print status"), bi("label", "Label created"), bi("tracking", "Tracking")],
};

/** Keys an operator may edit on this kind's page (plus "note"). */
export const manualKeys = (kind: Kind) => new Set(KIND_COLUMNS[kind].filter((c) => c.type !== "builtin").map((c) => c.key));

/** List views per kind; "nodesign" needs a Dropbox design folder (Embroidery, Laser). */
export const KIND_VIEWS: Record<Kind, string[]> = {
  EMBROIDERY: ["todo", "nodesign", "nolabel", "printed", "labelled", "cancelled", "all"],
  CUSTOM_DTF: ["todo", "nolabel", "printed", "labelled", "cancelled", "all"],
  LASER: ["todo", "nodesign", "nolabel", "printed", "labelled", "cancelled", "all"],
  APPAREL: ["todo", "nolabel", "printed", "labelled", "cancelled", "all"],
  DTF_TRANSFER: ["todo", "nolabel", "printed", "labelled", "cancelled", "all"],
  OTHER: ["todo", "nolabel", "printed", "labelled", "cancelled", "all"],
};
