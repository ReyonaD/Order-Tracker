// Etsy work types and the columns each page shows. Mirror of backend/src/config/etsyKinds.ts —
// keep the two in sync.
export type Kind = "EMBROIDERY" | "CUSTOM_DTF" | "LASER" | "APPAREL";
export interface ColDef { key: string; label: string; type: "select" | "text" | "builtin" }
const sel = (key: string, label: string): ColDef => ({ key, label, type: "select" });
const txt = (key: string, label: string): ColDef => ({ key, label, type: "text" });
const bi = (key: string, label: string): ColDef => ({ key, label, type: "builtin" });

export const KIND_LABEL: Record<Kind, string> = { EMBROIDERY: "Embroidery", CUSTOM_DTF: "Custom DTF", LASER: "Laser", APPAREL: "Apparel" };
export const KIND_ICON: Record<Kind, string> = { EMBROIDERY: "🧵", CUSTOM_DTF: "🖼", LASER: "🔦", APPAREL: "👕" };
/** sidebar view key ↔ kind */
export const KIND_VIEW: Record<Kind, string> = { EMBROIDERY: "embroidery", CUSTOM_DTF: "customdtf", LASER: "laser", APPAREL: "apparel" };
export const VIEW_KIND: Record<string, Kind> = Object.fromEntries(Object.entries(KIND_VIEW).map(([k, v]) => [v, k as Kind]));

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
};

/** Manual values that are real columns on the order; the rest come from `fields`. */
export const REAL_COLUMNS = new Set(["customerService", "orderStatus", "designStatus", "logoOrText", "preparedBy", "printStatus"]);

export const KIND_VIEWS: Record<Kind, string[]> = {
  EMBROIDERY: ["todo", "nodesign", "nolabel", "printed", "labelled", "cancelled", "all"],
  CUSTOM_DTF: ["todo", "nolabel", "printed", "labelled", "cancelled", "all"],
  LASER: ["todo", "nodesign", "nolabel", "printed", "labelled", "cancelled", "all"],
  APPAREL: ["todo", "nolabel", "printed", "labelled", "cancelled", "all"],
};
