import { useEffect, useState, type ReactNode, Fragment } from "react";
import { api, session, setSignedOutHandler, type Usage, type Drives, type JoinReq } from "./api";
import { Icon, Logo, Toaster, NavIcon } from "./ui";
import { SignIn } from "./screens/SignIn";
import { Join } from "./screens/Join";
import { Files } from "./screens/Files";
import { Keys } from "./screens/Keys";
import { Connect } from "./screens/Connect";
import { UsagePage } from "./screens/Usage";
import { BillingPage } from "./screens/Billing";
import { Account } from "./screens/Account";
import { Members } from "./screens/Members";
import { Encryption } from "./screens/Encryption";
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

const AFTER = "remotessd_after_signin";

const NAV = [
  { to: "/files", label: "Files", icon: "files", group: "Drive" },
  { to: "/keys", label: "Agent keys", icon: "key" },
  { to: "/connect", label: "Connect", icon: "plug" },
  { to: "/encryption", label: "Encryption", icon: "key" },
  { to: "/usage", label: "Usage", icon: "chart", group: "Account" },
  { to: "/members", label: "Members", icon: "users" },
  { to: "/billing", label: "Billing", icon: "card" },
  { to: "/account", label: "Account", icon: "user" },
];

export function App() {
  const [path, setPath] = useState(location.pathname);
  const [signedIn, setSignedIn] = useState(!!session.token);
  const [drawer, setDrawer] = useState(false);
  setPathGlobal = setPath;
  useAutoReload();
  // Plan and usage for the sidebar badge and the limit banner: read on sign-in, on each page change and
  // every 5 minutes (one account call each).
  const [usage, setUsage] = useState<Usage | null>(null);
  // None of it runs on the agent approval page (/join), which has no sidebar and signs in on its own.
  const shell = signedIn && path !== "/join";
  useEffect(() => {
    if (!shell) return;
    let live = true;
    const read = () => api.usage().then((u) => live && setUsage(u)).catch(() => {});
    read();
    const t = setInterval(read, 300_000);
    return () => { live = false; clearInterval(t); };
  }, [shell, path]);
  // Agent requests waiting for this person's approval (also emailed): read on sign-in, on each page change
  // and every minute, for the banner and Agent keys.
  const [pending, setPending] = useState<JoinReq[]>([]);
  useEffect(() => {
    if (!shell) { setPending([]); return; }
    let live = true;
    const read = () => api.joinPending().then((r) => live && setPending(r.requests)).catch(() => {});
    read();
    const t = setInterval(read, 60_000);
    return () => { live = false; clearInterval(t); };
  }, [shell, path]);
  // Which drives this person can use and whether they own the current one (a team member doesn't).
  const [drives, setDrives] = useState<Drives | null>(null);
  useEffect(() => {
    if (!shell) { setDrives(null); return; }
    let live = true;
    api.drives().then((d) => live && setDrives(d)).catch(() => {});
    return () => { live = false; };
  }, [shell, session.drive]);
  const member = drives?.role === "member";
  const teamOwner = drives?.drives.find((d) => d.drive === drives.current)?.owner;
  // Members is for the owner of a Team drive; Billing is the owner's only.
  const nav = NAV.filter((n) => n.to === "/members" ? !member && usage?.plan === "team" : n.to === "/billing" ? !member : true);
  useEffect(() => {
    const pop = () => setPath(location.pathname);
    window.addEventListener("popstate", pop);
    setSignedOutHandler(() => { setSignedIn(false); if (location.pathname !== "/join") navigate("/signin", true); });
    return () => window.removeEventListener("popstate", pop);
  }, []);
  // A plan picked on the website: once signed in, continue on Billing, which starts its checkout.
  useEffect(() => { const p = signedIn && takePlanIntent(); if (p) navigate(`/billing?plan=${p}`, true); }, [signedIn]);
  useEffect(() => { setDrawer(false); window.scrollTo(0, 0); }, [path.split("/")[1]]);

  // Agent sign-up approval: opened from the emailed link, signed in or not (see screens/Join.tsx).
  if (path === "/join") return <><Join onSignedIn={() => setSignedIn(true)}
    onNeedSignIn={(back) => { try { sessionStorage.setItem(AFTER, back); } catch { /* private mode */ } setSignedIn(false); navigate("/signin", true); }} /><Toaster /></>;

  if (path === "/signin" || !signedIn) {
    // A link opened while signed out (an agent's confirm link, say) opens again after sign-in, also when the
    // sign-in leaves the page (Google, GitHub).
    if (path !== "/signin" && path !== "/") try { sessionStorage.setItem(AFTER, location.pathname + location.search); } catch { /* private mode */ }
    return <><SignIn onSignedIn={(to) => {
      let back: string | null = null;
      try { back = sessionStorage.getItem(AFTER); sessionStorage.removeItem(AFTER); } catch { /* private mode */ }
      setSignedIn(true); navigate(to || back || "/files", true);
    }} /><Toaster /></>;
  }

  const top = "/" + path.split("/")[1];
  let page: ReactNode;
  switch (top) {
    case "/": case "/files": page = <Files path={decodeURIComponent(path.slice(6)) || "/"} />; break;
    case "/keys": page = <Keys />; break;
    case "/connect": page = <Connect />; break;
    case "/usage": page = <UsagePage />; break;
    case "/billing": page = <BillingPage />; break;
    case "/members": page = <Members />; break;
    case "/encryption": page = <Encryption />; break;
    case "/account": page = <Account drives={drives} onSwitched={() => { setUsage(null); navigate("/files", true); }} onSignedOut={() => { setSignedIn(false); navigate("/signin", true); }}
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
          {nav.map((n) => (
            <Fragment key={n.to}>
              {n.group && <div className="nav-label">{n.group}</div>}
              <Link to={n.to} className={top === n.to ? "on" : ""} onClick={() => setDrawer(false)}><NavIcon n={n.icon} />{n.label}</Link>
            </Fragment>
          ))}
        </nav>
        <div className="foot tiny">
          {member ? <span data-testid="team-of" style={{ overflowWrap: "anywhere" }}>Team drive of {teamOwner}</span>
            : usage && <Link to="/billing" className="plan-badge" onClick={() => setDrawer(false)}>{usage.planName} plan</Link>}
          <span style={{ overflowWrap: "anywhere" }}>{session.email}</span>
        </div>
      </aside>
      <main className="main">{pending.length > 0 && top !== "/keys" && <RequestBanner list={pending} />}{usage && top !== "/usage" && top !== "/billing" && <LimitBanner u={usage} member={member} />}{page}</main>
      <Toaster />
    </div>
  );
}

// Shown on every page except Usage and Billing (which have their own notices) once this month's operations
// or the storage reach 80% of the plan, so the limit doesn't arrive without warning. Over the operation limit,
// saves are refused until the month resets while reads keep working; over the storage limit, uploads are refused.
// One request: who asks, for what, the code, and Review (the approval page). Several: a link to Agent keys.
function RequestBanner({ list }: { list: JoinReq[] }) {
  const r = list[0];
  if (list.length > 1) return <div className="notice req-banner" data-testid="req-banner"><Icon n="key" /><span><b>{list.length} agents</b> are waiting for your approval.</span><Link to="/keys" className="btn primary">Review</Link></div>;
  return (
    <div className="notice req-banner" data-testid="req-banner"><Icon n="key" />
      <span><b>{r.agent}</b> {r.widen_from ? <>asks for more access{r.folder && r.folder !== "/" ? <> to <code>{r.folder}</code></> : null}</> : "asks to connect to your drive"}. Code <code>{r.code}</code>.</span>
      <a className="btn primary" href={"/join?id=" + r.id}>Review</a>
    </div>
  );
}

function LimitBanner({ u, member }: { u: Usage; member: boolean }) {
  const ops = u.opsLimit ? u.ops / u.opsLimit : 0, disk = u.storageLimit ? u.storageBytes / u.storageLimit : 0;
  const resets = new Date(u.resets + "T00:00:00Z").toLocaleDateString([], { month: "long", day: "numeric", timeZone: "UTC" });
  let text = "";
  if (ops >= 1) text = `You've used this month's operations, so saving is paused until ${resets}. Reading your files still works.`;
  else if (disk >= 1) text = "Your drive is full, so new files and changes can't be saved.";
  else if (ops >= 0.8) text = `You've used ${Math.floor(ops * 100)}% of this month's operations. It resets on ${resets}.`;
  else if (disk >= 0.8) text = `Your drive is ${Math.floor(disk * 100)}% full.`;
  if (!text) return null;
  return <div className={"notice limit-banner" + (ops >= 1 || disk >= 1 ? " err" : "")}>{text} {member ? "The drive's owner can change the plan." : <Link to="/billing">See plans</Link>}</div>;
}
