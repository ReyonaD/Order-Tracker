import { useState } from "react";
import { useAuth } from "../auth/AuthContext";
import EmbroideryPanel from "../components/embroidery/EmbroideryPanel";
import { KIND_ICON, KIND_LABEL, KIND_VIEW, Kind, VIEW_KIND } from "../components/embroidery/kinds";
import Sidebar from "../components/Sidebar";
import { ThemeToggle } from "../theme";

// The whole app for the EMBROIDERY role: the Etsy pages (Embroidery, Custom DTF, Laser, Apparel) and nothing else.
export default function EmbroideryOnlyPage() {
  const { user, logout } = useAuth();
  const [view, setView] = useState(KIND_VIEW.EMBROIDERY);
  const kind: Kind = VIEW_KIND[view] ?? "EMBROIDERY";
  return (
    <div className="app-layout">
      <Sidebar activeView={view} onSelect={setView} platform="etsy" onPlatform={() => undefined} canEmbroidery embroideryOnly />
      <div className="main">
        <header className="topbar">
          <div className="topbar-title"><span className="platform-tag etsy">Etsy</span>{KIND_ICON[kind]} {KIND_LABEL[kind]}</div>
          <div className="spacer" />
          <div className="user-box">
            <ThemeToggle />
            <span className="user-name">{user?.name}</span>
            <span className="user-role">{user?.role}</span>
            <button className="link-btn" onClick={logout}>Sign out</button>
          </div>
        </header>
        <EmbroideryPanel kind={kind} />
      </div>
    </div>
  );
}
