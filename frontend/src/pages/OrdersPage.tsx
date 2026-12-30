import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { api, qs } from "../api/client";
import { useAuth } from "../auth/AuthContext";
import { Dropdowns, FacetSelection, FacetsResponse, FilterCond, OrdersResponse, PermissionsMatrix, Role, AdminUser } from "../types";
import { VIEWS } from "../views";
import Sidebar, { Platform, platformOf } from "../components/Sidebar";
import { ThemeToggle } from "../theme";
import FacetPanel from "../components/FacetPanel";
import OrdersTable from "../components/OrdersTable";
import ReportsPanel from "../components/ReportsPanel";
import SheetsPanel from "../components/SheetsPanel";
import StaffPanel from "../components/StaffPanel";
import FinancePanel from "../components/FinancePanel";
import PurchasesPanel from "../components/purchases/PurchasesPanel";
import ChasePanel from "../components/ChasePanel";
import FloorQueuePanel from "../components/FloorQueuePanel";
import DispatchPanel from "../components/DispatchPanel";
import StockPanel from "../components/stock/StockPanel";
import EmbroideryPanel from "../components/embroidery/EmbroideryPanel";
import { KIND_LABEL, VIEW_KIND } from "../components/embroidery/kinds";

export default function OrdersPage() {
  const { user, logout } = useAuth();
  // Shopify / Etsy: the sidebar shows one platform's pages at a time; the last choice is remembered per browser
  const [platform, setPlatformState] = useState<Platform>(() => (localStorage.getItem("ot_platform") === "etsy" ? "etsy" : "shopify"));
  const [activeView, setActiveView] = useState(() => (localStorage.getItem("ot_platform") === "etsy" ? "embroidery" : "all"));
  // switching back to Shopify returns to the page that was open there
  const lastShopifyView = useRef("all");
  const setPlatform = (p: Platform) => {
    setPlatformState(p);
    try { localStorage.setItem("ot_platform", p); } catch { /* private window */ }
    setActiveView(p === "etsy" ? "embroidery" : lastShopifyView.current);
  };
  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState("");
  const emptyFacet: FacetSelection = { month: "", day: "", store: "", pickup: "" };
  const [facet, setFacet] = useState<FacetSelection>(emptyFacet);
  const [facetOpen, setFacetOpen] = useState(() => localStorage.getItem("ot_facet_open") !== "false");
  const [columnFilters, setColumnFilters] = useState<FilterCond[]>([]);
  const [preview, setPreview] = useState(""); // admin "view as": "" | "role:<ROLE>" | "user:<id>"
  const [page, setPage] = useState(1);
  const pageSize = 100;

  // "View as" (admin preview) shows the tabs a plain user of that role gets: the per-user
  // extras (Reports, Sheets, Staff, Etsy, Finance boxes) are off, EMBROIDERY sees only Embroidery.
  // "View as" a user takes that account's role AND its own tab boxes.
  const usersQuery = useQuery({
    queryKey: ["users"], queryFn: () => api.get<{ users: AdminUser[] }>("/users"),
    enabled: user?.role === "ADMIN", staleTime: 60_000,
  });
  const previewOn = user?.role === "ADMIN" && preview !== "";
  const previewUser = preview.startsWith("user:") ? usersQuery.data?.users.find((u) => u.id === preview.slice(5)) : undefined;
  const previewRole = previewUser ? previewUser.role : preview.startsWith("role:") ? preview.slice(5) : "";
  // whose tab access applies: the previewed user, a plain user of the previewed role (no boxes), or me
  const acc = previewUser ?? (previewOn ? null : user);
  const accRole = previewOn ? previewRole : user?.role;
  const embroideryOnly = accRole === "EMBROIDERY";
  const canReports = accRole === "ADMIN" || !!acc?.canViewReports;
  const canSheets = accRole === "ADMIN" || !!acc?.canViewSheets;
  const canStaff = accRole === "ADMIN" || !!acc?.canViewStaff;
  const canEmbroidery = embroideryOnly || accRole === "ADMIN" || !!acc?.canViewEmbroidery;
  // Finance is sensitive: admins do NOT get it automatically — the explicit
  // (password-gated) canViewFinance flag is required for everyone.
  const canFinance = !!acc?.canViewFinance;
  const canDispatch = accRole === "ADMIN" || !!acc?.canDispatch;
  // a tab the previewed role can't open falls back to All Orders
  useEffect(() => {
    const allowed: Record<string, boolean> = {
      reports: canReports, sheets: canSheets, staff: canStaff, finance: canFinance, purchases: canFinance, dispatch: canDispatch,
      ...Object.fromEntries(Object.keys(VIEW_KIND).map((v) => [v, canEmbroidery])),
    };
    if (allowed[activeView] === false) { setActiveView("all"); setPlatformState("shopify"); }
  }, [activeView, canReports, canSheets, canStaff, canFinance, canEmbroidery, canDispatch]);
  const isReports = activeView === "reports";
  const isSheets = activeView === "sheets";
  const isStaff = activeView === "staff";
  const isFinance = activeView === "finance";
  const isPurchases = activeView === "purchases";
  const isChase = activeView === "chase";
  const isFloor = activeView === "floor";
  const isDispatch = activeView === "dispatch";
  const isStock = activeView === "stock";
  const etsyKind = VIEW_KIND[activeView];
  const isEmbroidery = !!etsyKind;
  const isPanel = isReports || isSheets || isStaff || isFinance || isPurchases || isChase || isFloor || isDispatch || isStock || isEmbroidery || embroideryOnly;
  const view = useMemo(() => VIEWS.find((v) => v.key === activeView) ?? VIEWS[0], [activeView]);

  // Single-store views break the facet down by pickup/shipping; multi-store views by store.
  const facetBy = view.params.store ? "pickup" : "store";

  // Base params (view + status + search) drive the facet panel.
  const baseParams = {
    ...view.params,
    ...(statusFilter ? { status: statusFilter } : {}),
    ...(search ? { search } : {}),
  };
  const params = {
    ...baseParams,
    ...(facet.month ? { month: facet.month } : {}),
    ...(facet.day ? { day: facet.day } : {}),
    ...(facet.store && !view.params.store ? { store: facet.store } : {}),
    ...(facet.pickup ? { pickup: facet.pickup } : {}),
    ...(columnFilters.length ? { filters: JSON.stringify(columnFilters) } : {}),
    page,
    pageSize,
  };

  const ordersQuery = useQuery({
    queryKey: ["orders", params],
    queryFn: () => api.get<OrdersResponse>(`/orders${qs(params)}`),
    // Poll so newly-arrived Shopify orders show up without a manual refresh.
    refetchInterval: 20000,
    enabled: !isPanel,
  });

  const facetsQuery = useQuery({
    queryKey: ["facets", baseParams, facetBy],
    queryFn: () => api.get<FacetsResponse>(`/orders/facets${qs({ ...baseParams, by: facetBy })}`),
    enabled: !isPanel,
  });

  const dropdownsQuery = useQuery({
    queryKey: ["dropdowns"],
    queryFn: () => api.get<{ options: Dropdowns }>("/dropdowns"),
    staleTime: 5 * 60 * 1000,
  });

  const permsQuery = useQuery({
    queryKey: ["permissions"],
    queryFn: () => api.get<{ permissions: PermissionsMatrix }>("/config/permissions"),
    staleTime: 5 * 60 * 1000,
  });
  const permissions = permsQuery.data?.permissions;
  // Roles an admin can preview = every non-admin role in the matrix (incl. custom).
  const previewRoles = permissions ? Object.keys(permissions) : [];

  // Admins can preview the app as another role (see what that role sees/edits).
  const isAdmin = user?.role === "ADMIN";
  const previewing = previewOn && previewRole !== "";
  const effectiveRole: Role = previewing ? (previewRole as Role) : user!.role;
  const effectivePerms = previewing ? permissions?.[previewRole] : permissions?.[user!.role];

  const total = ordersQuery.data?.total ?? 0;
  const totalPages = Math.max(1, Math.ceil(total / pageSize));

  return (
    <div className="app-layout">
      <Sidebar
        activeView={activeView}
        canReports={canReports}
        canSheets={canSheets}
        canStaff={canStaff}
        canEmbroidery={canEmbroidery}
        canFinance={canFinance}
        canDispatch={canDispatch}
        embroideryOnly={embroideryOnly}
        platform={embroideryOnly ? "etsy" : platform}
        onPlatform={setPlatform}
        onSelect={(k) => {
          setActiveView(k);
          if (platformOf(k) === "shopify") lastShopifyView.current = k;
          setFacet(emptyFacet);
          setPage(1);
        }}
      />

      {!isPanel && (facetOpen ? (
        <div className="facet-col">
          <div className="facet-head">
            <span>Filters</span>
            <button
              className="facet-toggle"
              title="Hide filters"
              onClick={() => { setFacetOpen(false); localStorage.setItem("ot_facet_open", "false"); }}
            >
              Hide «
            </button>
          </div>
          <FacetPanel
            facets={facetsQuery.data}
            selection={facet}
            onSelect={(sel) => {
              setFacet(sel);
              setPage(1);
            }}
          />
        </div>
      ) : (
        <button
          className="facet-rail"
          title="Show filters"
          onClick={() => { setFacetOpen(true); localStorage.setItem("ot_facet_open", "true"); }}
        >
          <span className="facet-rail-chevron">»</span>
          <span className="facet-rail-label">Filters</span>
        </button>
      ))}

      <div className="main">
        <header className="topbar">
          <div className="topbar-title"><span className={`platform-tag ${embroideryOnly || platform === "etsy" ? "etsy" : "shopify"}`}>{embroideryOnly || platform === "etsy" ? "Etsy" : "Shopify"}</span>{isChase ? "Chase list" : isFloor ? "Floor queue" : isDispatch ? "Dispatch" : isReports ? "Reports" : isSheets ? "Sheets" : isStaff ? "Staff" : isFinance ? "Finance" : isPurchases ? "Purchases" : isStock ? "Stock Inventory" : etsyKind ? KIND_LABEL[etsyKind] : embroideryOnly ? "Embroidery" : view.label}</div>
          {!isPanel && (
            <>
              <input
                className="search"
                placeholder="Search order no, tracking…"
                value={search}
                onChange={(e) => {
                  setSearch(e.target.value);
                  setPage(1);
                }}
              />
              <select
                className="status-filter"
                value={statusFilter}
                onChange={(e) => {
                  setStatusFilter(e.target.value);
                  setPage(1);
                }}
              >
                <option value="">All statuses</option>
                <option value="NEW">New</option>
                <option value="FULFILLED">Fulfilled</option>
                <option value="CANCELLED">Cancelled</option>
              </select>
            </>
          )}
          <div className="spacer" />
          {isAdmin && (
            <label className={`view-as ${previewing ? "active" : ""}`} title="Preview the app as another role or as a specific user">
              👁 View as
              <select value={preview} onChange={(e) => setPreview(e.target.value)}>
                <option value="">Admin (me)</option>
                <optgroup label="Roles">
                  {previewRoles.map((r) => (
                    <option key={r} value={`role:${r}`}>{r.replace("_", " ")}</option>
                  ))}
                </optgroup>
                <optgroup label="Users">
                  {(usersQuery.data?.users ?? []).filter((u) => u.active && u.id !== user?.id)
                    .sort((a, b) => a.name.localeCompare(b.name))
                    .map((u) => <option key={u.id} value={`user:${u.id}`}>{u.name} ({u.role.replace("_", " ")})</option>)}
                </optgroup>
              </select>
            </label>
          )}
          <div className="user-box">
            <ThemeToggle />
            {isAdmin && (
              <Link className="link-btn" to="/admin">
                Admin
              </Link>
            )}
            <span className="user-name">{user?.name}</span>
            <span className="user-role">{effectiveRole}</span>
            <button className="link-btn" onClick={logout}>
              Sign out
            </button>
          </div>
        </header>

        {previewing && (
          <div className="preview-banner">
            {previewUser ? (
              <>Previewing as <b>{previewUser.name}</b> ({previewUser.role.replace("_", " ")}) — tabs, columns and editing as this account sees them.</>
            ) : (
              <>Previewing as <b>{previewRole.replace("_", " ")}</b> — tabs, columns and editing reflect this role
              (per-user extras such as Reports or Embroidery access are not included).</>
            )}
            <button onClick={() => setPreview("")}>Exit preview</button>
          </div>
        )}

        {embroideryOnly ? (
          <EmbroideryPanel kind={etsyKind ?? "EMBROIDERY"} />
        ) : isReports && canReports ? (
          <ReportsPanel />
        ) : isSheets && canSheets ? (
          <SheetsPanel />
        ) : isStaff && canStaff ? (
          <StaffPanel />
        ) : isFinance && canFinance ? (
          <FinancePanel />
        ) : isPurchases && canFinance ? (
          <PurchasesPanel />
        ) : isChase ? (
          <ChasePanel isAdmin={user?.role === "ADMIN"} />
        ) : isStock ? (
          <StockPanel />
        ) : etsyKind && canEmbroidery ? (
          <EmbroideryPanel kind={etsyKind} />
        ) : isDispatch && canDispatch ? (
          <DispatchPanel />
        ) : isFloor ? (
          <FloorQueuePanel onOpenInOrders={(code) => { setActiveView("all"); setFacet(emptyFacet); setStatusFilter(""); setSearch(code); setPage(1); }} />
        ) : (
          <>
            <div className="table-wrap">
              {ordersQuery.isError && (
                <div className="banner error">
                  {(ordersQuery.error as Error)?.message || "Failed to load orders"}
                </div>
              )}
              <OrdersTable
                orders={ordersQuery.data?.orders ?? []}
                loading={ordersQuery.isLoading}
                role={effectiveRole}
                dropdowns={dropdownsQuery.data?.options}
                perms={effectivePerms}
                viewKey={activeView}
                filters={columnFilters}
                setFilters={(f) => { setColumnFilters(f); setPage(1); }}
              />
            </div>

            <footer className="pager">
              <span>
                {total} orders · page {page}/{totalPages}
              </span>
              <div className="spacer" />
              <button disabled={page <= 1} onClick={() => setPage((p) => p - 1)}>
                Prev
              </button>
              <button disabled={page >= totalPages} onClick={() => setPage((p) => p + 1)}>
                Next
              </button>
            </footer>
          </>
        )}
      </div>
    </div>
  );
}
