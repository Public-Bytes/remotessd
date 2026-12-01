import { useState } from "react";
import { api, session } from "../api";
import { BUILD_ID } from "../App";
import { shellName } from "../shell";
import { getThemePref, setThemePref, type ThemePref } from "../theme";

export function Account({ onSignedOut }: { onSignedOut: () => void }) {
  const [theme, setTheme] = useState<ThemePref>(getThemePref());
  const [working, setWorking] = useState(false);
  const signOut = async () => {
    setWorking(true);
    try { await api.logout(); } catch { /* the session is dropped here either way */ }
    session.clear(); onSignedOut();
  };
  return (
    <div className="page">
      <div className="page-head"><h1>Account</h1></div>
      <section className="card stack">
        <div><div className="muted small">Signed in as</div><div style={{ fontWeight: 500, overflowWrap: "anywhere" }}>{session.email}</div></div>
        <div><div className="muted small">Drive</div><code>{session.drive}</code></div>
        <div><button onClick={signOut} disabled={working}>{working ? "Signing out…" : "Sign out"}</button></div>
        <p className="tiny">Signing out ends this session only. Agent keys keep working until you turn them off.</p>
      </section>
      <section className="card stack">
        <h2>Appearance</h2>
        <div className="row wrap" role="radiogroup" aria-label="Theme">
          {(["system", "light", "dark"] as ThemePref[]).map((t) => (
            <button key={t} role="radio" aria-checked={theme === t} className={theme === t ? "primary" : ""} onClick={() => { setThemePref(t); setTheme(t); }}>
              {t === "system" ? "Match system" : t === "light" ? "Light" : "Dark"}
            </button>
          ))}
        </div>
      </section>
      <p className="tiny">remoteSSD web · build {BUILD_ID} · {shellName}</p>
    </div>
  );
}
