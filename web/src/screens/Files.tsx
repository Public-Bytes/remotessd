import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, drive, watch, ApiError, CLIENT_ID, type Entry, type SearchHit, type FeedEvent } from "../api";
import { navigate, busy } from "../App";
import { startDownload } from "../shell";
import { Icon, Modal, fmtBytes, fmtDate, toast } from "../ui";

const parentOf = (p: string) => p.slice(0, p.lastIndexOf("/")) || "/";
const baseName = (p: string) => p.slice(p.lastIndexOf("/") + 1);
const join = (dir: string, name: string) => (dir === "/" ? "" : dir) + "/" + name;
const urlFor = (p: string) => "/files" + p.split("/").map(encodeURIComponent).join("/").replace(/\/$/, "");
const IMG = /\.(png|jpe?g|gif|webp|avif|bmp|svg|ico)$/i;
const TEXT = /\.(txt|md|markdown|csv|tsv|json|jsonl|ya?ml|toml|ini|cfg|conf|log|xml|html?|css|scss|js|mjs|cjs|ts|tsx|jsx|py|rb|go|rs|java|kt|swift|c|h|cc|cpp|hpp|cs|php|sh|bash|zsh|fish|sql|env|gitignore|dockerfile|makefile|lock|r|lua|pl|vue|svelte)$/i;
const errText = (e: unknown) => {
  if (e instanceof ApiError) {
    if (e.errno === "EQUOTA") return "Monthly operation limit reached. See Usage to upgrade.";
    if (e.errno === "ENOSPC") return "Storage limit reached. Delete files or upgrade your plan.";
    if (e.errno === "EEXIST") return "Something with that name already exists here.";
    if (e.errno === "ENOTEMPTY") return "The destination is a folder that isn't empty.";
    return e.message;
  }
  return "Couldn't reach remoteSSD. Check your connection.";
};
const validName = (n: string) => !!n && !n.includes("/") && n !== "." && n !== "..";

type Upload = { id: number; name: string; size: number; sent: number; state: "up" | "done" | "error"; error?: string };
type Dialog =
  | { t: "preview"; e: Entry | SearchHit }
  | { t: "rename"; e: Entry }
  | { t: "move"; e: Entry }
  | { t: "delete"; e: Entry }
  | { t: "mkdir" }
  | null;

export function Files({ path }: { path: string }) {
  const [entries, setEntries] = useState<Entry[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [live, setLive] = useState(false);
  const [flash, setFlash] = useState<Set<string>>(new Set());
  const [dialog, setDialog] = useState<Dialog>(null);
  const [menu, setMenu] = useState<string | null>(null);
  const [uploads, setUploads] = useState<Upload[]>([]);
  const [dragging, setDragging] = useState(false);
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<{ q: string; results: SearchHit[]; truncated: boolean } | null>(null);
  const [searching, setSearching] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const pathRef = useRef(path); pathRef.current = path;

  const load = useCallback(async (p = pathRef.current) => {
    try {
      const r = await drive.list(p);
      if (p !== pathRef.current) return;
      setEntries(r.entries.map(({ data, ...e }) => e)); setErr(null);
    } catch (e) {
      if (p !== pathRef.current) return;
      if (e instanceof ApiError && (e.errno === "ENOENT" || e.errno === "ENOTDIR") && p !== "/") { toast(`${p} isn't there any more`); navigate(urlFor(parentOf(p)), true); return; }
      setErr(errText(e)); setEntries((x) => x ?? []);
    }
  }, []);
  useEffect(() => { setEntries(null); setHits(null); setQuery(""); load(path); }, [path]);

  // Live updates: the change feed reports every save, move and delete on the drive, from any person or agent.
  const pending = useRef<number | undefined>();
  useEffect(() => watch((ev: FeedEvent) => {
    if (ev.c === CLIENT_ID) return; // our own change, already shown
    const here = pathRef.current;
    const touched = [ev.path, ev.to].filter(Boolean) as string[];
    if (!touched.some((p) => parentOf(p) === here || p === here)) return;
    if (ev.type === "delete" && ev.path === here) { toast("This folder was deleted elsewhere"); navigate(urlFor(parentOf(here)), true); return; }
    setFlash((f) => new Set([...f, ...touched]));
    setTimeout(() => setFlash(new Set()), 1700);
    clearTimeout(pending.current);
    pending.current = window.setTimeout(() => load(), 250);
  }, setLive), []);

  // ---- uploads
  const uploadFiles = async (items: { file: File; rel: string }[]) => {
    const base = pathRef.current;
    for (const { file, rel } of items) {
      const id = Math.random();
      setUploads((u) => [...u, { id, name: rel, size: file.size, sent: 0, state: "up" }]);
      busy.n++;
      try {
        await drive.upload(join(base, rel), file, (sent) => setUploads((u) => u.map((x) => (x.id === id ? { ...x, sent } : x))));
        setUploads((u) => u.map((x) => (x.id === id ? { ...x, sent: x.size, state: "done" } : x)));
        if (pathRef.current === base) load();
      } catch (e) {
        setUploads((u) => u.map((x) => (x.id === id ? { ...x, state: "error", error: errText(e) } : x)));
      } finally { busy.n--; }
    }
    setTimeout(() => setUploads((u) => u.filter((x) => x.state !== "done")), 4000);
  };

  useEffect(() => {
    let depth = 0;
    const has = (e: DragEvent) => !!e.dataTransfer && [...e.dataTransfer.types].includes("Files");
    const enter = (e: DragEvent) => { if (!has(e)) return; e.preventDefault(); depth++; setDragging(true); };
    const over = (e: DragEvent) => { if (has(e)) e.preventDefault(); };
    const leave = (e: DragEvent) => { if (!has(e)) return; depth = Math.max(0, depth - 1); if (!depth) setDragging(false); };
    const drop = async (e: DragEvent) => {
      if (!has(e)) return;
      e.preventDefault(); depth = 0; setDragging(false);
      const out: { file: File; rel: string }[] = [];
      const roots = [...(e.dataTransfer!.items || [])].map((i) => (i as any).webkitGetAsEntry?.()).filter(Boolean);
      if (!roots.length) { for (const f of e.dataTransfer!.files) out.push({ file: f, rel: f.name }); }
      const walk = async (en: any, pre: string): Promise<void> => {
        if (en.isFile) { const f: File = await new Promise((res, rej) => en.file(res, rej)); out.push({ file: f, rel: pre + f.name }); return; }
        const rd = en.createReader();
        for (;;) {
          const batch: any[] = await new Promise((res, rej) => rd.readEntries(res, rej));
          if (!batch.length) break;
          for (const c of batch) await walk(c, pre + en.name + "/");
        }
      };
      for (const r of roots) await walk(r, "");
      if (out.length) uploadFiles(out);
    };
    window.addEventListener("dragenter", enter); window.addEventListener("dragover", over);
    window.addEventListener("dragleave", leave); window.addEventListener("drop", drop);
    return () => { window.removeEventListener("dragenter", enter); window.removeEventListener("dragover", over); window.removeEventListener("dragleave", leave); window.removeEventListener("drop", drop); };
  }, []);

  // ---- search (by name and by content, in this folder and below)
  useEffect(() => {
    const qs = query.trim();
    if (!qs) { setHits(null); return; }
    const h = setTimeout(async () => {
      setSearching(true);
      try { const r = await drive.search(qs, path); setHits({ q: qs, ...r }); }
      catch (e) { toast(errText(e)); }
      finally { setSearching(false); }
    }, 350);
    return () => clearTimeout(h);
  }, [query, path]);

  const download = async (p: string) => {
    try { startDownload((await api.link(p)).url); } catch (e) { toast(errText(e)); }
  };
  const open = (e: Entry | SearchHit) => (e.kind === "d" ? navigate(urlFor(e.path)) : setDialog({ t: "preview", e }));
  const sorted = useMemo(() => (entries || []).slice().sort((a, b) => (a.kind === "d" ? 0 : 1) - (b.kind === "d" ? 0 : 1) || baseName(a.path).localeCompare(baseName(b.path))), [entries]);
  const crumbs = path === "/" ? [] : path.split("/").filter(Boolean);

  return (
    <div className="page" onClick={() => setMenu(null)}>
      <div className="page-head">
        <h1>Files</h1>
        <span className="pill" title={live ? "Changes from people and agents show up as they happen" : "Reconnecting to live updates"}>
          <span className={"dot" + (live ? " live" : "")} />{live ? "Live" : "Connecting"}
        </span>
      </div>

      <div className="toolbar">
        <div className="search">
          <Icon n="search" />
          <input type="search" placeholder={path === "/" ? "Search files" : `Search in ${baseName(path)}`} value={query} onChange={(e) => setQuery(e.target.value)} aria-label="Search" />
        </div>
        <button aria-label="New folder" onClick={() => setDialog({ t: "mkdir" })}><Icon n="newfolder" /><span className="hide-phone">New folder</span></button>
        <button className="primary" onClick={() => fileInput.current?.click()}><Icon n="upload" />Upload</button>
        <input ref={fileInput} type="file" multiple hidden data-testid="file-input" onChange={(e) => { const fs = [...(e.target.files || [])]; e.target.value = ""; uploadFiles(fs.map((f) => ({ file: f, rel: f.name }))); }} />
      </div>

      <nav className="crumbs" aria-label="Folder">
        <button onClick={() => navigate("/files")}>My drive</button>
        {crumbs.map((c, i) => (
          <span key={i} className="row" style={{ gap: 2 }}><span className="sep">/</span>
            <button onClick={() => navigate(urlFor("/" + crumbs.slice(0, i + 1).join("/")))}>{c}</button></span>
        ))}
      </nav>

      {err && <div className="notice err" role="alert">{err} <button className="ghost" onClick={() => load()}>Retry</button></div>}

      {hits ? (
        <div className="card flush">
          <div className="keyrow"><b className="grow">{searching ? "Searching…" : `${hits.results.length}${hits.truncated ? "+" : ""} results for “${hits.q}”`}</b><button className="ghost" onClick={() => setQuery("")}>Clear</button></div>
          {hits.results.length === 0 && !searching && <div className="empty">Nothing matches. Search looks at names, and inside text files up to 64 KB.</div>}
          {hits.results.map((h) => (
            <div key={h.path + h.match} className="keyrow" style={{ cursor: "pointer" }} onClick={() => open(h)}>
              <Icon n={h.kind === "d" ? "folder" : IMG.test(h.path) ? "image" : "file"} className={h.kind === "d" ? "folder" : ""} />
              <div className="grow">
                <div style={{ overflowWrap: "anywhere" }}>{h.path}</div>
                {h.lines?.map((l) => <div key={l.line} className="tiny mono" style={{ overflowWrap: "anywhere" }}>{l.line}: {l.text}</div>)}
              </div>
              <span className="pill">{h.match}</span>
            </div>
          ))}
        </div>
      ) : (
        <div className="card flush">
          {entries === null ? <div className="empty">Loading…</div> : sorted.length === 0 ? (
            <div className="empty">
              <Icon n="upload" /><b style={{ color: "var(--ink)" }}>This folder is empty</b>
              <span>Drop files here, or use Upload.</span>
            </div>
          ) : (
            <table className="files">
              <thead><tr><th>Name</th><th className="num">Size</th><th className="num col-date">Modified</th><th className="acts"><span className="sr">Actions</span></th></tr></thead>
              <tbody>
                {sorted.map((e) => (
                  <tr key={e.path} className={flash.has(e.path) ? "flash" : ""} data-path={e.path}>
                    <td style={{ maxWidth: 0, width: "100%" }}>
                      <div className="name" onClick={() => open(e)} role="button" tabIndex={0} onKeyDown={(k) => k.key === "Enter" && open(e)}>
                        <Icon n={e.kind === "d" ? "folder" : e.kind === "l" ? "link" : IMG.test(e.path) ? "image" : "file"} className={e.kind === "d" ? "folder" : ""} />
                        <span>{baseName(e.path)}</span>
                      </div>
                    </td>
                    <td className="num">{e.kind === "f" ? fmtBytes(e.size) : ""}</td>
                    <td className="num col-date">{fmtDate(e.mtime)}</td>
                    <td className="acts">
                      <div className="menu" onClick={(x) => x.stopPropagation()}>
                        <button className="icon ghost" aria-label={`Actions for ${baseName(e.path)}`} onClick={() => setMenu(menu === e.path ? null : e.path)}><Icon n="more" /></button>
                        {menu === e.path && (
                          <div className="pop" role="menu" onClick={() => setMenu(null)}>
                            {e.kind === "f" && <button role="menuitem" onClick={() => setDialog({ t: "preview", e })}><Icon n="eye" />Preview</button>}
                            {e.kind === "f" && <button role="menuitem" onClick={() => download(e.path)}><Icon n="download" />Download</button>}
                            <button role="menuitem" onClick={() => setDialog({ t: "rename", e })}><Icon n="edit" />Rename</button>
                            <button role="menuitem" onClick={() => setDialog({ t: "move", e })}><Icon n="move" />Move</button>
                            <button role="menuitem" className="danger" onClick={() => setDialog({ t: "delete", e })}><Icon n="trash" />Delete</button>
                          </div>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      )}

      {dragging && <div className="drop"><div>Drop to upload to {path === "/" ? "My drive" : baseName(path)}</div></div>}
      {uploads.length > 0 && (
        <div className="uploads"><div className="card">
          {uploads.map((u) => (
            <div key={u.id} className="stack" style={{ gap: 6 }}>
              <div className="row small"><span className="grow" style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{u.name}</span>
                <span className="tiny">{u.state === "done" ? "Done" : u.state === "error" ? "Failed" : `${fmtBytes(u.sent)} of ${fmtBytes(u.size)}`}</span>
                {u.state !== "up" && <button className="icon ghost" style={{ height: 24, width: 24 }} aria-label="Dismiss" onClick={() => setUploads((x) => x.filter((y) => y.id !== u.id))}><Icon n="x" /></button>}
              </div>
              {u.state === "error" ? <div className="tiny" style={{ color: "var(--danger)" }}>{u.error}</div> : <div className="bar"><i style={{ width: `${u.size ? (100 * u.sent) / u.size : 100}%` }} /></div>}
            </div>
          ))}
        </div></div>
      )}

      {dialog?.t === "preview" && <Preview e={dialog.e} onClose={() => setDialog(null)} onDownload={() => download(dialog.e.path)} />}
      {dialog?.t === "mkdir" && (
        <NameDialog title="New folder" label="Folder name" initial="" action="Create" onClose={() => setDialog(null)}
          run={async (n) => { await drive.mkdir(join(path, n)); load(); }} />
      )}
      {dialog?.t === "rename" && (
        <NameDialog title={`Rename ${baseName(dialog.e.path)}`} label="New name" initial={baseName(dialog.e.path)} action="Rename" onClose={() => setDialog(null)}
          run={async (n) => { await drive.mv(dialog.e.path, join(parentOf(dialog.e.path), n)); load(); }} />
      )}
      {dialog?.t === "move" && <MoveDialog e={dialog.e} onClose={() => setDialog(null)} onDone={() => load()} />}
      {dialog?.t === "delete" && <DeleteDialog e={dialog.e} onClose={() => setDialog(null)} onDone={() => load()} />}
    </div>
  );
}

function NameDialog({ title, label, initial, action, run, onClose }: { title: string; label: string; initial: string; action: string; run: (n: string) => Promise<void>; onClose: () => void }) {
  const [v, setV] = useState(initial);
  const [err, setErr] = useState<string | null>(null);
  const [working, setWorking] = useState(false);
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    const n = v.trim();
    if (!validName(n)) { setErr("Names can't be empty or contain /"); return; }
    setWorking(true);
    try { await run(n); onClose(); } catch (x) { setErr(errText(x)); setWorking(false); }
  };
  return (
    <Modal title={title} onClose={onClose}>
      <form className="stack" onSubmit={submit}>
        <label className="field">{label}<input autoFocus value={v} onChange={(e) => setV(e.target.value)} onFocus={(e) => { const i = e.target.value.lastIndexOf("."); e.target.setSelectionRange(0, i > 0 ? i : e.target.value.length); }} /></label>
        {err && <div className="notice err">{err}</div>}
        <div className="acts"><button type="button" onClick={onClose}>Cancel</button><button className="primary" disabled={working}>{action}</button></div>
      </form>
    </Modal>
  );
}

function MoveDialog({ e, onClose, onDone }: { e: Entry; onClose: () => void; onDone: () => void }) {
  const [dir, setDir] = useState(parentOf(e.path));
  const [folders, setFolders] = useState<string[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    setFolders(null);
    drive.list(dir).then((r) => setFolders(r.entries.filter((x) => x.kind === "d" && x.path !== e.path).map((x) => x.path).sort()), (x) => setErr(errText(x)));
  }, [dir]);
  const go = async () => {
    try { await drive.mv(e.path, join(dir, baseName(e.path))); onDone(); onClose(); toast(`Moved to ${dir === "/" ? "My drive" : dir}`); } catch (x) { setErr(errText(x)); }
  };
  return (
    <Modal title={`Move ${baseName(e.path)}`} onClose={onClose}>
      <div className="row small"><span className="muted">To:</span><b className="grow" style={{ overflowWrap: "anywhere" }}>{dir === "/" ? "My drive" : dir}</b>
        {dir !== "/" && <button className="ghost" onClick={() => setDir(parentOf(dir))}><Icon n="back" />Up</button>}</div>
      <div className="card flush" style={{ maxHeight: 260, overflow: "auto" }}>
        {folders === null ? <div className="empty">Loading…</div> : folders.length === 0 ? <div className="empty small">No folders inside</div> :
          folders.map((f) => <div key={f} className="keyrow" style={{ cursor: "pointer", padding: "10px 14px" }} onClick={() => setDir(f)}><Icon n="folder" className="folder" /><span className="grow">{baseName(f)}</span></div>)}
      </div>
      {err && <div className="notice err">{err}</div>}
      <div className="acts"><button onClick={onClose}>Cancel</button><button className="primary" disabled={dir === parentOf(e.path)} onClick={go}>Move here</button></div>
    </Modal>
  );
}

function DeleteDialog({ e, onClose, onDone }: { e: Entry; onClose: () => void; onDone: () => void }) {
  const [working, setWorking] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const go = async () => {
    setWorking("Deleting…");
    try {
      if (e.kind === "d") await drive.removeTree(e.path, (p) => setWorking(`Deleting ${baseName(p)}…`));
      else await drive.rm(e.path);
      onDone(); onClose(); toast(`Deleted ${baseName(e.path)}`);
    } catch (x) { setErr(errText(x)); setWorking(null); onDone(); }
  };
  return (
    <Modal title={`Delete ${baseName(e.path)}?`} onClose={onClose}>
      <p className="muted">{e.kind === "d" ? "This folder and everything in it will be deleted." : "This file will be deleted."} Deleted files stay in the drive's history for 30 days.</p>
      {err && <div className="notice err">{err}</div>}
      <div className="acts"><button onClick={onClose}>Cancel</button><button className="primary" style={{ background: "var(--danger)", color: "#fff" }} disabled={!!working} onClick={go}>{working || "Delete"}</button></div>
    </Modal>
  );
}

function Preview({ e, onClose, onDownload }: { e: Entry | SearchHit; onClose: () => void; onDownload: () => void }) {
  const [s, set] = useState<{ img?: string; text?: string; none?: string } | null>(null);
  useEffect(() => {
    let url: string | undefined, live = true;
    (async () => {
      const isImg = IMG.test(e.path), maybeText = TEXT.test(e.path) || !/\.[^/]+$/.test(baseName(e.path)) || e.size < 4096;
      if (isImg && e.size <= 25e6) {
        const b = await (await drive.read(e.path)).blob();
        url = URL.createObjectURL(e.path.toLowerCase().endsWith(".svg") ? new Blob([b], { type: "image/svg+xml" }) : b);
        if (live) set({ img: url });
      } else if (!isImg && maybeText && e.size <= 2e6) {
        const buf = new Uint8Array(await (await drive.read(e.path)).arrayBuffer());
        if (buf.subarray(0, 8000).includes(0)) { if (live) set({ none: "This looks like a binary file." }); return; }
        if (live) set({ text: new TextDecoder().decode(buf) });
      } else if (live) set({ none: e.size > 2e6 ? "This file is too big to preview here." : "No preview for this kind of file." });
    })().catch((x) => live && set({ none: errText(x) }));
    return () => { live = false; if (url) URL.revokeObjectURL(url); };
  }, [e.path]);
  return (
    <Modal title={baseName(e.path)} onClose={onClose} wide>
      <div className="tiny">{fmtBytes(e.size)} · version {e.version} · {fmtDate(e.mtime)}</div>
      {!s ? <div className="empty">Loading…</div> : s.img ? <img className="preview-img" src={s.img} alt={baseName(e.path)} /> :
        s.text != null ? <pre className="preview-text" data-testid="preview-text">{s.text}</pre> : <div className="empty">{s.none}</div>}
      <div className="acts"><button className="primary" onClick={onDownload}><Icon n="download" />Download</button></div>
    </Modal>
  );
}
