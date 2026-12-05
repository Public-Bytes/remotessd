import { useEffect, useState, type ReactNode, Fragment } from "react";
import { api, session, setSignedOutHandler } from "./api";
import { Icon, Logo, Toaster, NavIcon } from "./ui";
import { SignIn } from "./screens/SignIn";
import { Join } from "./screens/Join";
import { Files } from "./screens/Files";
import { Keys } from "./screens/Keys";
import { Connect } from "./screens/Connect";
import { UsagePage } from "./screens/Usage";
import { BillingPage } from "./screens/Billing";
import { Account } from "./screens/Account";
import { takePlanIntent } from "./plans";

declare const __BUILD_ID__: string;
export const BUILD_ID = __BUILD_ID__;

// ---- a tiny router over history.pushState
let setPathGlobal: (p: string) => void = () => {};
export function navigate(to: string, replace = false) {
  if (to === location.pathname + location.search) return;
  replace ? history.replaceState(null, "", to) : history.pushState(null, "", to);
  setPathGlobal(location.pathname);
}
export function Link({ to, children, className, onClick }: { to: string; children: ReactNode; className?: string; onClick?: () => void }) {
  return <a href={to} className={className} onClick={(e) => { if (e.metaKey || e.ctrlKey || e.shiftKey) return; e.preventDefault(); onClick?.(); navigate(to); }}>{children}</a>;
}

// Work that must not be cut off by an automatic reload (uploads in progress).
export const busy = { n: 0 };

// Reload when a new build is deployed: the Worker reports the build id at /api/version. Checked every
// 2 minutes and whenever the app comes back to the foreground; never while an upload is running.
function useAutoReload() {
  useEffect(() => {
    let stop = false;
    const check = async () => {
      if (stop || document.visibilityState === "hidden") return;
      try {
        const { build } = await api.version();
        if (build && build !== BUILD_ID && busy.n === 0) location.reload();
      } catch { /* offline: try later */ }
    };
    const t = setInterval(check, 120_000);
    const vis = () => document.visibilityState === "visible" && check();
    document.addEventListener("visibilitychange", vis);
    window.addEventListener("focus", vis);
    check();
    return () => { stop = true; clearInterval(t); document.removeEventListener("visibilitychange", vis); window.removeEventListener("focus", vis); };
  }, []);
}

const NAV = [
  { to: "/files", label: "Files", icon: "files", group: "Drive" },
  { to: "/keys", label: "Agent keys", icon: "key" },
  { to: "/connect", label: "Connect", icon: "plug" },
  { to: "/usage", label: "Usage", icon: "chart", group: "Account" },
  { to: "/billing", label: "Billing", icon: "card" },
  { to: "/account", label: "Account", icon: "user" },
];

export function App() {
  const [path, setPath] = useState(location.pathname);
  const [signedIn, setSignedIn] = useState(!!session.token);
  const [drawer, setDrawer] = useState(false);
  setPathGlobal = setPath;
  useAutoReload();
  useEffect(() => {
    const pop = () => setPath(location.pathname);
    window.addEventListener("popstate", pop);
    setSignedOutHandler(() => { setSignedIn(false); navigate("/signin", true); });
    return () => window.removeEventListener("popstate", pop);
  }, []);
  // A plan picked on the website: once signed in, continue on Billing, which starts its checkout.
  useEffect(() => { const p = signedIn && takePlanIntent(); if (p) navigate(`/billing?plan=${p}`, true); }, [signedIn]);
  useEffect(() => { setDrawer(false); window.scrollTo(0, 0); }, [path.split("/")[1]]);

  // Agent sign-up approval: opened from the emailed link, signed in or not (see screens/Join.tsx).
  if (path === "/join") return <><Join onSignedIn={() => setSignedIn(true)} /><Toaster /></>;

  if (path === "/signin" || !signedIn) {
    return <><SignIn onSignedIn={(to = "/files") => { setSignedIn(true); navigate(to, true); }} /><Toaster /></>;
  }

  const top = "/" + path.split("/")[1];
  let page: ReactNode;
  switch (top) {
    case "/": case "/files": page = <Files path={decodeURIComponent(path.slice(6)) || "/"} />; break;
    case "/keys": page = <Keys />; break;
    case "/connect": page = <Connect />; break;
    case "/usage": page = <UsagePage />; break;
    case "/billing": page = <BillingPage />; break;
    case "/account": page = <Account onSignedOut={() => { setSignedIn(false); navigate("/signin", true); }}
      onDeleted={() => { setSignedIn(false); navigate("/signin?deleted=1", true); }} />; break;
    default: page = <div className="page"><h1>Not found</h1><p className="muted">There's no page here. <Link to="/files">Go to your files</Link>.</p></div>;
  }

  return (
    <div className="app">
      <header className="top">
        <button className="icon ghost" aria-label="Menu" onClick={() => setDrawer(true)}><Icon n="menu" /></button>
        <div className="logo"><Logo height={20} /></div>
      </header>
      <div className={"drawer-bg" + (drawer ? " open" : "")} onClick={() => setDrawer(false)} />
      <aside className={"side" + (drawer ? " open" : "")} aria-label="Main">
        <div className="logo"><Logo height={20} /></div>
        <nav className="nav">
          {NAV.map((n) => (
            <Fragment key={n.to}>
              {n.group && <div className="nav-label">{n.group}</div>}
              <Link to={n.to} className={top === n.to ? "on" : ""} onClick={() => setDrawer(false)}><NavIcon n={n.icon} />{n.label}</Link>
            </Fragment>
          ))}
        </nav>
        <div className="foot tiny"><span style={{ overflowWrap: "anywhere" }}>{session.email}</span></div>
      </aside>
      <main className="main">{page}</main>
      <Toaster />
    </div>
  );
}
