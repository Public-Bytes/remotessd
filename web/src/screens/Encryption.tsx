import { useEffect, useState } from "react";
import { session, ApiError } from "../api";
import * as enc from "../e2ee";
import { CopyButton, Icon, Modal, fmtWhen, toast } from "../ui";

const say = (e: unknown) => (e instanceof ApiError || e instanceof Error ? e.message : String(e));
const deviceLabel = () => ((globalThis as any).remoteSSDShell ? "Desktop app" : "Browser") + (navigator.platform ? ` on ${navigator.platform}` : "");

// Keeps a component in step with the open drive key (unlocked, locked, re-keyed).
export function useCrypt() {
  const [, set] = useState(0);
  useEffect(() => enc.onChange(() => set((n) => n + 1)), []);
  return enc.current();
}

// Shown where the drive's files would be when the drive is end-to-end encrypted and this device hasn't
// opened its key: unlock with this device's key, ask for access from a device that has it, or use the
// recovery kit.
export function Unlock({ onOpen, title, note }: { onOpen?: () => void; title?: string; note?: string }) {
  const drive = session.drive!;
  const [has, setHas] = useState<boolean | null>(null);
  const [code, setCode] = useState<string | null>(null);
  const [kit, setKit] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    enc.hasDeviceKey(drive).then(async (h) => {
      if (h && await enc.opensQuietly(drive) && await tryOpen(true)) return;
      setHas(h);
    }, () => setHas(false));
  }, [drive]);

  const tryOpen = async (quiet = false) => {
    try {
      const r = await enc.unlock(drive);
      if (r === "open") { onOpen?.(); return true; }
      if (r === "waiting" && !quiet) setErr("This device asked for access, and it hasn't been approved yet. Approve it on a device that has the key.");
      if (r === "nokey") setHas(false);
    } catch (e) { if (!quiet) setErr(say(e)); }
    return false;
  };
  // After asking for access, keep checking until a device approves it.
  useEffect(() => {
    if (!code) return;
    const t = setInterval(async () => { if (await tryOpen(true)) clearInterval(t); }, 3000);
    return () => clearInterval(t);
  }, [code]);

  return (
    <section className="card stack" data-testid="e2ee-unlock">
      <h2><Icon n="key" /> {title || "This drive is in end-to-end mode"}</h2>
      <p className="muted">{note || "Its files can only be opened with a key that stays on your devices."} The key is kept in {enc.protectedBy()}.</p>
      {err && <div className="notice err" role="alert">{err}</div>}
      {has && !code && <div className="acts"><button className="primary" disabled={busy} onClick={async () => { setBusy(true); setErr(null); await tryOpen(); setBusy(false); }}>Unlock</button></div>}
      {code ? (
        <>
          <p>On a device that has the key, approve this code (Encryption page, or <code>remotessd e2ee approve</code>). This page opens the drive once it's approved.</p>
          <div className="secret"><code data-testid="e2ee-code">{code}</code></div>
          <div className="acts"><CopyButton text={code} label="Copy code" /></div>
        </>
      ) : has === false && kit === null && (
        <div className="acts">
          <button className="primary" disabled={busy} onClick={async () => { setBusy(true); setErr(null); try { setCode(await enc.link(drive, deviceLabel())); } catch (e) { setErr(say(e)); } setBusy(false); }}>Ask for access from this device</button>
          <button onClick={() => setKit("")}>Use the recovery kit</button>
        </div>
      )}
      {kit !== null && !code && (
        <>
          <label className="stack">Recovery kit<textarea rows={3} value={kit} onChange={(e) => setKit(e.target.value)} placeholder="The 52 letters and digits from your recovery kit" data-testid="e2ee-kit" /></label>
          <div className="acts"><button onClick={() => setKit(null)}>Cancel</button>
            <button className="primary" disabled={busy || !kit.trim()} onClick={async () => { setBusy(true); setErr(null); try { await enc.recover(drive, kit, deviceLabel()); onOpen?.(); } catch (e) { setErr(say(e)); } setBusy(false); }}>Open the drive</button></div>
        </>
      )}
    </section>
  );
}

export function Encryption() {
  const cr = useCrypt();
  const [st, setSt] = useState<enc.Status | null>(null);
  const [reqs, setReqs] = useState<{ fp: string; label: string | null; created: number }[]>([]);
  const [err, setErr] = useState<string | null>(null);
  const [kit, setKit] = useState<string | null>(null);
  const [code, setCode] = useState("");
  const [off, setOff] = useState<enc.Status["recipients"][0] | null>(null);
  const [log, setLog] = useState<string[] | null>(null);
  const [e2e, setE2e] = useState(false);
  const [toE2e, setToE2e] = useState(false);
  const holds = !!st?.server?.holds;
  const load = async () => {
    try {
      const s = await enc.status(cr?.dev.fp || "");
      setSt(s); setErr(null);
      if (s.enabled && cr) setReqs((await enc.requests()).requests);
    } catch (e) { setErr(say(e)); }
  };
  useEffect(() => { load(); }, [cr?.epoch, !!cr]);

  // Runs a re-key (after removing someone, or on its own) and shows its progress.
  const run = async (f: (l: (t: string) => void) => Promise<unknown>) => {
    const lines: string[] = [];
    const l = (t: string) => { lines.push(t); setLog([...lines]); };
    setLog([]);
    try { await f(l); l("Done."); } catch (e) { l("Stopped: " + say(e) + " Run the re-key again to continue where it stopped."); }
    load();
  };

  return (
    <div className="page">
      <div className="page-head"><h1>Encryption</h1>{cr && <button onClick={() => enc.lock()}>Lock</button>}</div>
      <p className="muted">Post-quantum encryption: AES-256 for your files, and ML-KEM with X25519 for every key exchange. File names, contents and hashes are stored encrypted; the server still sees how many files there are, their sizes and when they change.
        {st?.enabled && (holds
          ? " remoteSSD holds a copy of the drive key, so the web app, AI connectors and the Python SDK can use the drive. End-to-end mode removes that copy."
          : " This drive is in end-to-end mode: only your devices hold the key, and remoteSSD can't read the files.")}</p>
      {err && <div className="notice err" role="alert">{err}</div>}
      {!st ? <div className="card"><div className="empty">Loading…</div></div> : !st.enabled ? (
        <section className="card stack">
          <h2>Encryption is off</h2>
          <p className="muted">It can be turned on for an empty drive. This device gets the key, and you get a recovery kit to keep somewhere safe. remoteSSD keeps a copy of the key too, so the web app, AI connectors (remote MCP), the Python SDK and download links keep working.</p>
          <label className="row" style={{ gap: 8 }}><input type="checkbox" checked={e2e} onChange={(e) => setE2e(e.target.checked)} data-testid="e2ee-e2e" />
            <span>End-to-end mode: remoteSSD keeps no copy, so only your devices can read the files. AI connectors and the Python SDK can't read the drive, and each browser needs a key you approve.</span></label>
          <div className="acts"><button className="primary" data-testid="e2ee-init" onClick={async () => {
            try { const r = await enc.init(session.drive!, deviceLabel(), e2e); setKit(r.kit); toast(`Encryption is on. This device's key is kept in ${r.where}.`); load(); } catch (e) { setErr(say(e)); }
          }}>Turn on encryption</button></div>
        </section>
      ) : !cr ? (
        <>
          {holds && (
            <section className="card stack" data-testid="e2ee-grant-card">
              <h2>Get a key for this browser</h2>
              <p className="muted">Your files already work here without one. A key in this browser is needed to approve your other browsers and computers (each shows a code to compare), re-key the drive or turn on end-to-end mode. Agents asking for folders are approved on Agent keys, not here. You also get a recovery kit to keep somewhere safe.</p>
              <div className="acts"><button className="primary" data-testid="e2ee-grant" onClick={async () => {
                try { const r = await enc.grant(session.drive!, deviceLabel()); setKit(r.kit); toast(`This browser's key is kept in ${r.where}.`); load(); } catch (e) { setErr(say(e)); }
              }}>Get a key</button></div>
            </section>
          )}
          <Unlock onOpen={load} {...(holds ? { title: "Or open a key you already have", note: "With a recovery kit, or by approval from a device that has the key." } : {})} />
        </>
      ) : (
        <>
          {st.rekey && (
            <div className="notice">A re-key to key {st.rekey.epoch} started {fmtWhen(st.rekey.started)} and hasn't finished. Saves wait until it does.
              <button className="ghost" onClick={() => run((l) => enc.rekey(l))}>Continue it</button></div>
          )}
          <section className="card stack">
            <h2>Approve a device or agent</h2>
            <p className="muted">On the new device, ask for access (here, or with <code>remotessd e2ee link</code>), then type the code it shows. Compare the whole code, so the server can't slip in a key of its own.</p>
            <div className="row" style={{ gap: 8 }}>
              <input className="grow mono" value={code} onChange={(e) => setCode(e.target.value)} placeholder="XXXX-XXXX-XXXX-XXXX-XXXX" aria-label="Code" data-testid="e2ee-approve-code" />
              <button className="primary" disabled={!code.trim()} onClick={async () => {
                try { toast(`Approved ${await enc.approve(code)}`); setCode(""); load(); } catch (e) { setErr(say(e)); }
              }}>Approve</button>
            </div>
            {reqs.length > 0 && <div className="tiny muted">Waiting: {reqs.map((r) => `${r.label || "device"} (${enc.linkCode(r.fp).slice(0, 5)}…)`).join(", ")}</div>}
          </section>
          <section className="card stack" data-testid="e2ee-mode">
            <h2>{holds ? "End-to-end mode is off" : "End-to-end mode is on"}</h2>
            {holds ? (
              <>
                <p className="muted">remoteSSD holds a copy of the drive key, so the web app, AI connectors, the Python SDK and download links work. Turning on end-to-end mode removes that copy and re-keys the drive here, so only your devices can read the files. After that, AI connectors and the Python SDK can't read the drive, and each browser needs a key you approve.</p>
                <div className="acts"><button onClick={() => setToE2e(true)}>Turn on end-to-end mode</button></div>
              </>
            ) : (
              <>
                <p className="muted">Only your devices hold the key. To use the drive from AI connectors (remote MCP), the Python SDK, or a browser without a key, give remoteSSD a copy of the key.</p>
                {st.server && <div className="acts"><button onClick={async () => { try { await enc.serverCopy(); toast("remoteSSD now holds a copy of the key"); load(); } catch (e) { setErr(say(e)); } }}>Turn off end-to-end mode</button></div>}
              </>
            )}
          </section>
          <section className="card flush">
            <div className="keyrow"><b className="grow">Who holds the key</b><span className="tiny">Key {st.epoch}</span></div>
            {st.recipients.map((r) => (
              <div key={r.fp} className="keyrow" data-testid="e2ee-recipient">
                <Icon n="key" />
                <div className="grow"><div>{r.label || "device"}{r.fp === cr.dev.fp && <span className="pill">this device</span>}</div>
                  <div className="tiny mono">{enc.linkCode(r.fp)}, added {fmtWhen(r.created)}</div></div>
                {r.fp !== cr.dev.fp && r.fp !== st.server?.fp && <button className="ghost" onClick={() => setOff(r)}>Remove</button>}
              </div>
            ))}
          </section>
          <section className="card stack">
            <h2>Re-key</h2>
            <p className="muted">Makes a new drive key and encrypts every file again with it, here in this tab. Removing someone does this by itself, so a key they copied stops working. Keep this tab open until it finishes; if it stops, it continues where it left off.</p>
            <div className="acts"><button onClick={() => run((l) => enc.rekey(l))}>Re-key now</button></div>
          </section>
        </>
      )}
      {kit && (
        <Modal title="Your recovery kit" onClose={() => {}}>
          <div className="notice">{e2e
            ? "If every device with the key is lost, this kit is the only way to open the drive. Nobody else, including remoteSSD, can recover it. It's shown only once."
            : "Keep it to add a device if every device with the key is lost, or to turn on end-to-end mode later. It's shown only once."}</div>
          <div className="secret"><code data-testid="e2ee-kit-text">{kit}</code></div>
          <div className="acts"><CopyButton text={kit} label="Copy kit" className="primary" /><button onClick={() => setKit(null)}>I saved it</button></div>
        </Modal>
      )}
      {off && (
        <Modal title={`Remove “${off.label || "device"}”?`} onClose={() => setOff(null)}>
          <p className="muted">Its access key is turned off, and the drive is re-keyed here, so the old key can't open new or existing files. Keep this tab open until it finishes.</p>
          <div className="acts"><button onClick={() => setOff(null)}>Cancel</button>
            <button className="primary" style={{ background: "var(--danger)", color: "#fff" }} onClick={() => { const r = off; setOff(null); run((l) => enc.remove(r.fp, l)); }}>Remove and re-key</button></div>
        </Modal>
      )}
      {toE2e && st?.server && (
        <Modal title="Turn on end-to-end mode?" onClose={() => setToE2e(false)}>
          <p className="muted">remoteSSD's copy of the key is removed and the drive is re-keyed here. AI connectors (remote MCP), the Python SDK, download links and browsers without a key stop reading the drive. Keep this tab open until it finishes.</p>
          <div className="acts"><button onClick={() => setToE2e(false)}>Cancel</button>
            <button className="primary" onClick={() => { const fp = st.server!.fp; setToE2e(false); run((l) => enc.remove(fp, l)); }}>Turn on end-to-end mode</button></div>
        </Modal>
      )}
      {log && (
        <Modal title="Re-key" onClose={() => setLog(null)}>
          <div className="tiny mono stack" data-testid="e2ee-log">{log.length ? log.map((l, i) => <div key={i}>{l}</div>) : "Starting…"}</div>
          <div className="acts"><button onClick={() => setLog(null)}>Close</button></div>
        </Modal>
      )}
    </div>
  );
}
