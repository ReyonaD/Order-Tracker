import { VIEWS, GROUP_LABELS, ViewDef } from "../views";
import { KIND_ICON, KIND_LABEL, KIND_VIEW, Kind } from "./embroidery/kinds";

// The app is split by sales platform. Everything built so far is the Shopify / DTF
// business; the Etsy side starts with Embroidery and grows as more Etsy work moves here.
export type Platform = "shopify" | "etsy";
export const ETSY_VIEWS = new Set(Object.values(KIND_VIEW));
export const platformOf = (view: string): Platform => (ETSY_VIEWS.has(view) ? "etsy" : "shopify");

interface Props {
  activeView: string;
  onSelect: (key: string) => void;
  platform: Platform;
  onPlatform: (p: Platform) => void;
  canReports?: boolean;
  canSheets?: boolean;
  canStaff?: boolean;
  canEmbroidery?: boolean;
  /** "View as" EMBROIDERY: that role sees nothing but the Embroidery page */
  embroideryOnly?: boolean;
  canFinance?: boolean;
  canDispatch?: boolean;
}

const GROUP_ORDER: ViewDef["group"][] = ["all", "stores", "production", "deadline", "status"];

export default function Sidebar({ activeView, onSelect, platform, onPlatform, canReports, canSheets, canStaff, canEmbroidery, canFinance, canDispatch, embroideryOnly }: Props) {
  const item = (key: string, label: string, extra = "") => (
    <button className={`sidebar-item sidebar-reports ${extra} ${activeView === key ? "active" : ""}`} onClick={() => onSelect(key)}>
      {label}
    </button>
  );
  // the Etsy side exists only for accounts that can open something there
  const showEtsy = !!canEmbroidery;
  const switcher = (
    <div className="platform-switch" role="tablist" aria-label="Platform">
      {!embroideryOnly && (
        <button role="tab" aria-selected={platform === "shopify"} className={platform === "shopify" ? "on" : ""} onClick={() => onPlatform("shopify")}>Shopify</button>
      )}
      {showEtsy && (
        <button role="tab" aria-selected={platform === "etsy"} className={platform === "etsy" ? "on" : ""} onClick={() => onPlatform("etsy")}>Etsy</button>
      )}
    </div>
  );

  if (embroideryOnly || platform === "etsy") {
    return (
      <aside className="sidebar">
        <div className="sidebar-brand">Order Tracker</div>
        {switcher}
        <nav>
          <div className="sidebar-group">
            {canEmbroidery && (Object.keys(KIND_VIEW) as Kind[]).map((k) => (
              <span key={k}>{item(KIND_VIEW[k], `${KIND_ICON[k]} ${KIND_LABEL[k]}`)}</span>
            ))}
          </div>
        </nav>
      </aside>
    );
  }
  return (
    <aside className="sidebar">
      <div className="sidebar-brand">Order Tracker</div>
      {switcher}
      <nav>
        <div className="sidebar-group">
          {/* Chase list is production-critical: everyone sees it. */}
          {item("chase", "🔥 Chase list")}
          {item("floor", "🖨 Floor queue")}
          {canDispatch && item("dispatch", "🧭 Dispatch", "sidebar-sub")}
          {item("stock", "📦 Stock Inventory")}
          {canReports && item("reports", "📊 Reports")}
          {canSheets && item("sheets", "🧾 Sheets")}
          {canStaff && item("staff", "👥 Staff")}
          {canFinance && item("finance", "💰 Finance")}
          {canFinance && item("purchases", "🧾 Purchases", "sidebar-sub")}
        </div>
        {GROUP_ORDER.map((group) => {
          const items = VIEWS.filter((v) => v.group === group);
          if (items.length === 0) return null;
          return (
            <div className="sidebar-group" key={group}>
              {GROUP_LABELS[group] && (
                <div className="sidebar-group-label">{GROUP_LABELS[group]}</div>
              )}
              {items.map((v) => (
                <button
                  key={v.key}
                  className={`sidebar-item ${activeView === v.key ? "active" : ""}`}
                  onClick={() => onSelect(v.key)}
                >
                  {v.label}
                </button>
              ))}
            </div>
          );
        })}
      </nav>
    </aside>
  );
}
