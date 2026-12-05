import { useEffect, useRef, useState } from "react";
import { api, session, ApiError } from "../api";
import { Logo } from "../ui";
import { useTurnstile } from "../turnstile";

const sentence = (m: string) => m.charAt(0).toUpperCase() + m.slice(1);

// Six boxes drawn over one real input, so paste, the keyboard's code suggestion and password managers all work.
function CodeBoxes({ value, bad, disabled, onChange }: { value: string; bad: boolean; disabled: boolean; onChange: (v: string) => void }) {
  const [focus, setFocus] = useState(false);
  return (
    <div className={"otp" + (bad ? " bad" : "")}>
      {[0, 1, 2, 3, 4, 5].map((i) => <i key={i} className={focus && i === Math.min(value.length, 5) ? "cur" : ""}>{value[i] || ""}</i>)}
      <input autoFocus aria-label="Sign-in code" inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]*" maxLength={6} disabled={disabled}
        value={value} onFocus={() => setFocus(true)} onBlur={() => setFocus(false)} onChange={(e) => onChange(e.target.value.replace(/\D/g, "").slice(0, 6))} />
    </div>
  );
}

// Sign in by email link: enter email -> "check your inbox" -> the emailed link opens /signin?token=...,
// which signs in with a POST (so mail scanners that open links can't use it up) and lands in the app.
// The desktop app shows this page in its own window, which can't finish a Google or GitHub sign-in (Google
// refuses embedded browsers, and the app opens other sites in the system browser). There the provider opens in
// the system browser and shows a six-digit code, which is entered here like an emailed code.
// Provider marks for the sign-in buttons, as the providers' sign-in branding asks (Google's four-color G).
const MARKS = {
  google: <svg width="18" height="18" viewBox="0 0 48 48" aria-hidden><path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"/><path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"/><path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"/><path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"/></svg>,
  github: <svg width="18" height="18" viewBox="0 0 16 16" aria-hidden><path fill="currentColor" d="M8 0c4.42 0 8 3.58 8 8a8.013 8.013 0 0 1-5.45 7.59c-.4.08-.55-.17-.55-.38 0-.27.01-1.13.01-2.2 0-.75-.25-1.23-.54-1.48 1.78-.2 3.65-.88 3.65-3.95 0-.88-.31-1.59-.82-2.15.08-.2.36-1.02-.08-2.12 0 0-.67-.22-2.2.82-.64-.18-1.32-.27-2-.27-.68 0-1.36.09-2 .27-1.53-1.03-2.2-.82-2.2-.82-.44 1.1-.16 1.92-.08 2.12-.51.56-.82 1.28-.82 2.15 0 3.06 1.86 3.75 3.64 3.95-.23.2-.44.55-.51 1.07-.46.21-1.61.55-2.33-.66-.15-.24-.6-.83-1.23-.82-.67.01-.27.38.01.53.34.19.73.9.82 1.13.16.45.68 1.31 2.69.94 0 .67.01 1.3.01 1.49 0 .21-.15.45-.55.38A7.995 7.995 0 0 1 0 8c0-4.42 3.58-8 8-8Z"/></svg>,
};
const IN_APP = /remoteSSD-Desktop\//.test(navigator.userAgent);
const randomChallenge = () => btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
  .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

export function SignIn({ onSignedIn }: { onSignedIn: (to?: string) => void }) {
  const qs = new URLSearchParams(location.search);
  const token = qs.get("token");
  // then=delete: the link confirms deleting the account, so it lands on the delete dialog.
  const then = qs.get("then") === "delete" ? "/account?delete=1" : undefined;
  const [deleted] = useState(qs.get("deleted") === "1");
  const [step, setStep] = useState<"email" | "sent" | "verifying" | "failed">(token ? "verifying" : "email");
  const [email, setEmail] = useState(session.email || "");
  // error=: a Google or GitHub sign-in that came back without signing in (src/oauth.js in the Worker).
  const [err, setErr] = useState<string | null>(qs.get("error"));
  const [via, setVia] = useState<string | null>(null); // "Google" or "GitHub" while waiting for the browser's code
  const [providers, setProviders] = useState<{ google: string | null; github: string | null }>({ google: null, github: null });
  const hasProviders = !!(providers.google || providers.github);
  const [challenge, setChallenge] = useState("");
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const started = useRef(false);
  const ts = useTurnstile();

  useEffect(() => {
    if (qs.get("error")) history.replaceState(null, "", "/signin");
    api.config().then((c) => c.signInWith && setProviders(c.signInWith), () => {});
  }, []);

  useEffect(() => {
    if (!token || started.current) return;
    started.current = true;
    history.replaceState(null, "", "/signin"); // the token is single-use; keep it out of history
    api.verify(token).then(
      (r) => { session.save(r.session, r.account.email); onSignedIn(then); },
      (e) => { setErr(e instanceof ApiError ? e.message : "Couldn't reach remoteSSD. Check your connection and try again."); setStep("failed"); },
    );
  }, []);

  const submitCode = async (c: string) => {
    if (busy || c.length !== 6) return;
    setBusy(true); setErr(null);
    try {
      const r = await api.verify(undefined, challenge, c);
      session.save(r.session, r.account.email); onSignedIn(then);
    } catch (x) { setErr(x instanceof ApiError ? sentence(x.message) : "Check your connection and try again."); setBusy(false); }
  };

  const send = async (e?: React.FormEvent) => {
    e?.preventDefault();
    // A visible challenge wants a click first; sending without it would only be refused for a new address.
    if (ts.shown && !(await ts.token(0))) { setErr("Tick the box below to confirm you're a person, then send the code."); return; }
    setBusy(true); setErr(null);
    try { const r = await api.requestCode(email.trim(), await ts.token()); setChallenge(r.challenge); setCode(""); setVia(null); setStep("sent"); }
    catch (x) { setErr(x instanceof ApiError ? sentence(x.message) : "Couldn't reach remoteSSD. Check your connection and try again."); }
    finally { setBusy(false); ts.reset(); }
  };

  return (
    <div className="auth">
      <div className="card bare">
        <div className="logo"><Logo height={30} /></div>
        {step === "email" && (
          <form className="stack" onSubmit={send}>
            {deleted && <div className="notice ok" role="status" data-testid="account-deleted">Your account was deleted. Your files are being erased now.</div>}
            {hasProviders && (
              <div className="stack" style={{ gap: 10 }}>
                {([["github", "GitHub", true], ["google", "Google", false]] as const).map(([k, name, dark]) => providers[k] && (IN_APP
                  ? <button key={k} type="button" className={dark ? "primary" : ""} data-testid={k + "-signin"} onClick={() => {
                      const c = randomChallenge();
                      window.open(`${providers[k]}?app=${c}`, "_blank");
                      setChallenge(c); setCode(""); setErr(null); setVia(name); setStep("sent");
                    }}>{MARKS[k]}Continue with {name}</button>
                  : <a key={k} className={dark ? "btn primary" : "btn"} href={providers[k]!} data-testid={k + "-signin"}>{MARKS[k]}Continue with {name}</a>))}
              </div>
            )}
            {hasProviders && <div className="or" aria-hidden>or</div>}
            <label className="field">Email
              <input type="email" required autoComplete="email" inputMode="email" placeholder="you@example.com" value={email} onChange={(e) => setEmail(e.target.value)} />
            </label>
            {err && <div className="notice err" role="alert">{err}</div>}
            <button className={hasProviders ? "" : "primary"} disabled={busy || !email.trim()} type="submit">{busy ? "Sending…" : "Email me a sign-in code"}</button>
            <p className="tiny" style={{ textAlign: "center" }}>No password needed. Signing in creates your account if you don't have one.</p>
          </form>
        )}
        {!token && <div ref={ts.el} className={ts.shown ? "turnstile shown" : "turnstile"} data-testid="turnstile" />}
        {step === "sent" && (
          <div className="stack" data-testid="check-inbox">
            <h1 style={{ fontSize: 20 }}>{via ? "Finish in your browser" : "Check your inbox"}</h1>
            {via
              ? <p className="muted">We opened {via} in your browser. After you sign in there, enter the six-digit code it shows.</p>
              : <p className="muted">We sent a six-digit code to <b style={{ color: "var(--ink)" }}>{email}</b>. It works once and expires in 15 minutes.</p>}
            <form className="stack" onSubmit={(e) => { e.preventDefault(); submitCode(code); }}>
              <CodeBoxes value={code} bad={!!err} disabled={busy} onChange={(v) => { setCode(v); setErr(null); if (v.length === 6) submitCode(v); }} />
              <button className="primary" disabled={busy || code.length !== 6}>{busy ? "Checking…" : "Sign in"}</button>
            </form>
            {err && <div className="notice err" role="alert">{err}</div>}
            <div className="row wrap">
              {!via && <button onClick={() => send()} disabled={busy}>{busy ? "Sending…" : "Send again"}</button>}
              <button className="ghost" disabled={busy} onClick={() => { setStep("email"); setErr(null); setVia(null); }}>{via ? "Back" : "Use another email"}</button>
            </div>
          </div>
        )}
        {step === "verifying" && <div className="stack"><h1 style={{ fontSize: 20 }}>Signing you in…</h1><p className="muted">One moment.</p></div>}
        {step === "failed" && (
          <div className="stack">
            <h1 style={{ fontSize: 20 }}>That link didn't work</h1>
            <div className="notice err" role="alert">{err}</div>
            <button className="primary" onClick={() => { setStep("email"); setErr(null); }}>Get a sign-in code</button>
          </div>
        )}
      </div>
    </div>
  );
}
