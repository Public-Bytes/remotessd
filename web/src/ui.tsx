import { useEffect, useState, type ReactNode } from "react";

// ---- icons (24px stroke icons, drawn inline so the app works offline in the shells)
const P: Record<string, string> = {
  files: "M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z",
  folder: "M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z",
  file: "M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8zM14 3v5h5",
  image: "M4 5h16v14H4zM4 16l5-5 4 4 3-3 4 4M15 9h.01",
  link: "M10 14a5 5 0 0 0 7 0l3-3a5 5 0 0 0-7-7l-1 1M14 10a5 5 0 0 0-7 0l-3 3a5 5 0 0 0 7 7l1-1",
  key: "M21 2l-2 2m-7.6 7.6a5.5 5.5 0 1 1-7.8 7.8 5.5 5.5 0 0 1 7.8-7.8zm0 0L15.5 7.5m0 0l3 3L22 7l-3-3m-3.5 3.5L19 4",
  plug: "M9 3v5M15 3v5M6 8h12v3a6 6 0 0 1-12 0zM12 17v4",
  chart: "M4 20V10M10 20V4M16 20v-7M22 20H2",
  card: "M3 6h18v12H3zM3 10h18M7 15h3",
  user: "M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM4 21a8 8 0 0 1 16 0",
  users: "M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM2 21a7 7 0 0 1 14 0M16 3.5a4 4 0 0 1 0 7M18 14.5a6 6 0 0 1 4 6.5",
  upload: "M12 16V4M7 9l5-5 5 5M5 20h14",
  download: "M12 4v12M7 11l5 5 5-5M5 20h14",
  plus: "M12 5v14M5 12h14",
  branch: "M6 3v12M18 9a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM6 21a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM18 9a9 9 0 0 1-9 9",
  newfolder: "M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2zM12 10v6M9 13h6",
  search: "M11 18a7 7 0 1 0 0-14 7 7 0 0 0 0 14zM21 21l-5-5",
  more: "M12 6h.01M12 12h.01M12 18h.01",
  menu: "M4 7h16M4 12h16M4 17h16",
  x: "M6 6l12 12M18 6 6 18",
  copy: "M9 9h11v11H9zM5 15H4V4h11v1",
  check: "M5 12l5 5 9-10",
  sun: "M12 17a5 5 0 1 0 0-10 5 5 0 0 0 0 10zM12 1v2M12 21v2M4.2 4.2l1.4 1.4M18.4 18.4l1.4 1.4M1 12h2M21 12h2M4.2 19.8l1.4-1.4M18.4 5.6l1.4-1.4",
  moon: "M21 13A9 9 0 1 1 11 3a7 7 0 0 0 10 10z",
  refresh: "M20 11a8 8 0 1 0-2 6M20 4v7h-7",
  trash: "M4 7h16M10 11v6M14 11v6M5 7l1 13h12l1-13M9 7V4h6v3",
  edit: "M4 20h4L19 9l-4-4L4 16zM14 6l4 4",
  move: "M5 9l-3 3 3 3M9 5l3-3 3 3M15 19l-3 3-3-3M19 9l3 3-3 3M2 12h20M12 2v20",
  eye: "M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12zM12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z",
  out: "M15 4h4v16h-4M10 17l5-5-5-5M15 12H3",
  back: "M15 6l-6 6 6 6",
  next: "M9 6l6 6-6 6",
  minus: "M5 12h14",
  up: "M12 19V5M6 11l6-6 6 6",
  history: "M3 12a9 9 0 1 0 2.6-6.4M3 4v5h5M12 8v4l3 2",
  undo: "M9 14 4 9l5-5M4 9h11a5 5 0 0 1 0 10h-4",
};
export function Icon({ n, className = "" }: { n: string; className?: string }) {
  return (
    <svg className={"i " + className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.6} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={P[n] || P.file} />
    </svg>
  );
}

// ---- sidebar icons: the same drawings split into parts, so hovering a sidebar item can move one part
// (styles.css "sidebar icon motion"). Icons not listed here fall back to the plain Icon.
const NAV_PARTS: Record<string, [string, string][]> = {
  files: [["page", "M7 10V6.5a1 1 0 0 1 1-1h8a1 1 0 0 1 1 1V10"], ["", "M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"]],
  key: [["turn", P.key]],
  plug: [["prongs", "M9 3v5M15 3v5"], ["", "M6 8h12v3a6 6 0 0 1-12 0zM12 17v4"]],
  chart: [["bar b1", "M4 20V10"], ["bar b2", "M10 20V4"], ["bar b3", "M16 20v-7"], ["", "M22 20H2"]],
  card: [["", "M3 6h18v12H3zM3 10h18"], ["swipe", "M7 15h3"]],
  user: [["head", "M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8z"], ["", "M4 21a8 8 0 0 1 16 0"]],
};
export function NavIcon({ n }: { n: string }) {
  const parts = NAV_PARTS[n];
  if (!parts) return <Icon n={n} />;
  return (
    <svg className={"i nav-i nav-" + n} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.6} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {parts.map(([cls, d], i) => <path key={i} className={cls || undefined} d={d} />)}
    </svg>
  );
}

// ---- the remoteSSD lockup, drawn inline so the Lexend wordmark uses the bundled font
export function Logo({ height = 26 }: { height?: number }) {
  return (
    <svg viewBox="0 0 696 96" style={{ height, width: "auto", display: "block" }} role="img" aria-label="remoteSSD">
      <defs>
        <mask id="rssd-cut" maskUnits="userSpaceOnUse" x="90" y="10" width="80" height="50">
          <rect x="90" y="10" width="80" height="50" fill="#fff" />
          <rect x="90" y="28.57" width="29" height="2.4" rx="1.2" fill="#000" />
          <rect x="90" y="34.57" width="24.5" height="2.4" rx="1.2" fill="#000" />
          <rect x="130.5" y="45.97" width="2.2" height="6" rx="1.1" fill="#000" />
        </mask>
      </defs>
      <g transform="scale(3) translate(-102 -18)">
        <path mask="url(#rssd-cut)" fill="var(--logo-mark, currentColor)" d="M110 49 H144 A9 9 0 0 0 145 31 A13 13 0 0 0 120 27 A12 12 0 0 0 110 49 Z" />
        <g fill="#F2B13B">
          {[113.57, 116.97, 120.37, 123.77, 127.17, 133.97, 137.37, 140.77].map((x) => <rect key={x} x={x} y="44.37" width="2.1" height="4.64" rx="0.6" />)}
        </g>
      </g>
      <text x="186" y="93" textLength="510" lengthAdjust="spacing" fill="currentColor" fontFamily="Lexend, sans-serif" fontWeight="600" fontSize="100" letterSpacing="-2">remoteSSD</text>
    </svg>
  );
}

// ---- small pieces
export function Modal({ title, onClose, children, wide }: { title: ReactNode; onClose: () => void; children: ReactNode; wide?: boolean }) {
  useEffect(() => {
    const k = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", k); return () => window.removeEventListener("keydown", k);
  }, [onClose]);
  return (
    <div className="modal-bg" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className={"modal" + (wide ? " wide" : "")} role="dialog" aria-modal="true" aria-label={typeof title === "string" ? title : undefined}>
        <div className="row"><h2 className="grow" style={{ overflowWrap: "anywhere" }}>{title}</h2><button className="icon ghost" aria-label="Close" onClick={onClose}><Icon n="x" /></button></div>
        {children}
      </div>
    </div>
  );
}

export async function copyText(t: string) {
  try { await navigator.clipboard.writeText(t); return true; } catch {
    const ta = document.createElement("textarea"); ta.value = t; document.body.appendChild(ta); ta.select();
    const ok = document.execCommand("copy"); ta.remove(); return ok;
  }
}
export function CopyButton({ text, label = "Copy", className = "" }: { text: string; label?: string; className?: string }) {
  const [done, setDone] = useState(false);
  return (
    <button className={className} onClick={async () => { if (await copyText(text)) { setDone(true); setTimeout(() => setDone(false), 1500); } }}>
      <Icon n={done ? "check" : "copy"} />{done ? "Copied" : label}
    </button>
  );
}
export function Snippet({ code, wrap }: { code: string; wrap?: boolean }) {
  return <div className={wrap ? "snippet wrap-text" : "snippet"}><pre><code>{code}</code></pre><CopyButton text={code} /></div>;
}

let toastSet: ((t: string | null) => void) | null = null;
export const toast = (t: string) => toastSet?.(t);
export function Toaster() {
  const [t, setT] = useState<string | null>(null);
  useEffect(() => { toastSet = setT; return () => { toastSet = null; }; }, []);
  useEffect(() => { if (t) { const h = setTimeout(() => setT(null), 3200); return () => clearTimeout(h); } }, [t]);
  return t ? <div className="toast" role="status">{t}</div> : null;
}

export const fmtBytes = (n: number) => {
  if (n < 1000) return `${n} B`;
  const u = ["KB", "MB", "GB", "TB"]; let i = -1;
  do { n /= 1000; i++; } while (n >= 1000 && i < u.length - 1);
  return `${n < 10 ? n.toFixed(1) : Math.round(n)} ${u[i]}`;
};
export const fmtNum = (n: number) => n.toLocaleString("en-US");
export const fmtDate = (ms: number) => {
  const d = new Date(ms), now = new Date();
  return d.toDateString() === now.toDateString() ? d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })
    : d.toLocaleDateString([], { month: "short", day: "numeric", year: d.getFullYear() === now.getFullYear() ? undefined : "numeric" });
};
// Always the day and the time, for the Modified column.
export const fmtModified = (ms: number) => new Date(ms).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit",
  year: new Date(ms).getFullYear() === new Date().getFullYear() ? undefined : "numeric" });
export const fmtWhen = (ms: number) => new Date(ms).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

export function useAsync<T>(f: () => Promise<T>, deps: unknown[] = []) {
  const [s, set] = useState<{ data?: T; error?: any; loading: boolean }>({ loading: true });
  const [n, setN] = useState(0);
  useEffect(() => {
    let live = true; set((o) => ({ ...o, loading: true }));
    f().then((data) => live && set({ data, loading: false }), (error) => live && set({ error, loading: false }));
    return () => { live = false; };
  }, [...deps, n]);
  return { ...s, reload: () => setN((x) => x + 1) };
}
