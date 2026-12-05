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
      <div className="card">
        <div className="logo"><Logo height={30} /></div>
        {step === "email" && (
          <form className="stack" onSubmit={send}>
            {deleted && <div className="notice ok" role="status" data-testid="account-deleted">Your account was deleted. Your files are being erased now.</div>}
            <div className="stack" style={{ gap: 6 }}>
              <h1 style={{ fontSize: 20 }}>Sign in or create an account</h1>
              <p className="muted small">We'll email you a six-digit code. No password needed.</p>
            </div>
            <label className="field">Email
              <input type="email" required autoFocus autoComplete="email" inputMode="email" placeholder="you@example.com" value={email} onChange={(e) => setEmail(e.target.value)} />
            </label>
            {err && <div className="notice err" role="alert">{err}</div>}
            <button className="primary" disabled={busy || !email.trim()} type="submit">{busy ? "Sending…" : "Email me a sign-in code"}</button>
            {([["google", "Google"], ["github", "GitHub"]] as const).map(([k, name]) => providers[k] && (IN_APP
              ? <button key={k} type="button" data-testid={k + "-signin"} onClick={() => {
                  const c = randomChallenge();
                  window.open(`${providers[k]}?app=${c}`, "_blank");
                  setChallenge(c); setCode(""); setErr(null); setVia(name); setStep("sent");
                }}>Continue with {name}</button>
              : <a key={k} className="btn" href={providers[k]!} data-testid={k + "-signin"}>Continue with {name}</a>))}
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
