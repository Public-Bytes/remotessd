import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Unlock, useCrypt } from "./Encryption";
import { api, drive, watch, ApiError, CLIENT_ID, type Entry, type SearchHit, type FeedEvent, type Version, type Deleted, type CloneJob } from "../api";
import { navigate, busy, Link } from "../App";
import { startDownload } from "../shell";
import { Icon, Modal, fmtBytes, fmtDate, fmtModified, fmtWhen, toast } from "../ui";

const parentOf = (p: string) => p.slice(0, p.lastIndexOf("/")) || "/";
const baseName = (p: string) => p.slice(p.lastIndexOf("/") + 1);
const join = (dir: string, name: string) => (dir === "/" ? "" : dir) + "/" + name;
const urlFor = (p: string) => "/files" + p.split("/").map(encodeURIComponent).join("/").replace(/\/$/, "");
const IMG = /\.(png|jpe?g|gif|webp|avif|bmp|svg|ico)$/i;
const TEXT = /\.(txt|md|markdown|csv|tsv|json|jsonl|ya?ml|toml|ini|cfg|conf|log|xml|html?|css|scss|js|mjs|cjs|ts|tsx|jsx|py|rb|go|rs|java|kt|swift|c|h|cc|cpp|hpp|cs|php|sh|bash|zsh|fish|sql|env|gitignore|dockerfile|makefile|lock|r|lua|pl|vue|svelte)$/i;
const PDF = /\.pdf$/i;
const MEDIA: Record<string, string> = { mp4: "video/mp4", m4v: "video/mp4", webm: "video/webm", mov: "video/quicktime", ogv: "video/ogg", mp3: "audio/mpeg", m4a: "audio/mp4", aac: "audio/aac", wav: "audio/wav", ogg: "audio/ogg", oga: "audio/ogg", opus: "audio/ogg", flac: "audio/flac" };
const mediaType = (name: string) => MEDIA[name.slice(name.lastIndexOf(".") + 1).toLowerCase()];
// The most a preview reads into memory: a PDF, or a video or audio file on an encrypted drive (which is opened in the browser).
// Videos and audio on other drives stream from the drive, so they have no limit.
const MEM = 100e6;
const PdfView = lazy(() => import("../Pdf"));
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

// The order of the file list. Each column starts in the direction people want first, and the choice is kept in this browser.
type SortKey = "name" | "size" | "mtime";
type Sort = { key: SortKey; desc: boolean };
const SORTS: Record<SortKey, { label: string; title: string; desc: boolean; asc: string; dsc: string }> = {
  name: { label: "Name", title: "Sort by name", desc: false, asc: "A to Z", dsc: "Z to A" },
  size: { label: "Size", title: "Sort by size", desc: true, asc: "smallest first", dsc: "largest first" },
  mtime: { label: "Modified", title: "Sort by date modified", desc: true, asc: "oldest first", dsc: "newest first" },
};
const SORT = "remotessd_files_sort";
const loadSort = (): Sort => {
  try { const m = /^(name|size|mtime):(asc|desc)$/.exec(localStorage.getItem(SORT) || ""); if (m) return { key: m[1] as SortKey, desc: m[2] === "desc" }; } catch { /* storage blocked */ }
  return { key: "name", desc: false };
};
const byName = (a: Entry, b: Entry) => baseName(a.path).localeCompare(baseName(b.path));
const sizeOf = (e: Entry) => (e.kind === "f" ? e.size : 0); // folders and links show no size
// Folders stay first in every order. Entries that tie on size or date go by name, A to Z.
const compare = ({ key, desc }: Sort) => (a: Entry, b: Entry) =>
  (a.kind === "d" ? 0 : 1) - (b.kind === "d" ? 0 : 1)
  || (desc ? -1 : 1) * (key === "name" ? byName(a, b) : key === "size" ? sizeOf(a) - sizeOf(b) : a.mtime - b.mtime)
  || byName(a, b);

function SortButton({ k, sort, onSort, className = "" }: { k: SortKey; sort: Sort; onSort: (k: SortKey) => void; className?: string }) {
  const s = SORTS[k], on = sort.key === k;
  return (
    <button className={`sort ${on ? "on" : ""} ${on && sort.desc ? "desc" : ""} ${className}`} title={s.title} onClick={() => onSort(k)}>
      {s.label}{on && <span className="sr">, sorted {sort.desc ? s.dsc : s.asc}</span>}<Icon n="up" />
    </button>
  );
}

type Upload = { id: number; name: string; size: number; sent: number; state: "up" | "done" | "error"; error?: string };
type Dialog =
  | { t: "preview"; e: Entry | SearchHit }
  | { t: "rename"; e: Entry }
  | { t: "move"; e: Entry }
  | { t: "delete"; e: Entry }
  | { t: "mkdir" }
  | { t: "clone" }
  | { t: "versions"; path: string }
  | { t: "deleted" }
  | null;

export function Files({ path }: { path: string }) {
  // At phone width the search box shares a row with three buttons: a short placeholder fits it.
  const narrow = useMemo(() => typeof matchMedia !== "undefined" && matchMedia("(max-width: 760px)").matches, []);
  const [entries, setEntries] = useState<Entry[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [live, setLive] = useState(false);
  const [flash, setFlash] = useState<Set<string>>(new Set());
  const [dialog, setDialog] = useState<Dialog>(null);
  const [menu, setMenu] = useState<{ entry: Entry; anchor: HTMLElement } | null>(null);
  const closeMenu = useCallback(() => setMenu(null), []);
  useEffect(() => { setMenu(null); }, [path]);
  const [uploads, setUploads] = useState<Upload[]>([]);
  const [dragging, setDragging] = useState(false);
  const [query, setQuery] = useState("");
  const [cursor, setCursor] = useState("");
  const [hits, setHits] = useState<{ q: string; results: SearchHit[]; truncated: boolean; searched?: number; cursor?: string; partialReasons?: string[] } | null>(null);
  const [searching, setSearching] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const pathRef = useRef(path); pathRef.current = path;
  const [locked, setLocked] = useState(false);
  const cr = useCrypt();

  const load = useCallback(async (p = pathRef.current) => {
    try {
      const r = await drive.list(p);
      if (p !== pathRef.current) return;
      setEntries(r.entries.map(({ data, ...e }) => e)); setErr(null); setLocked(false);
    } catch (e) {
      if (p !== pathRef.current) return;
      if (e instanceof ApiError && e.errno === "EE2EE") { setLocked(true); setEntries([]); return; }
      if (e instanceof ApiError && (e.errno === "ENOENT" || e.errno === "ENOTDIR") && p !== "/") { toast(`${p} isn't there any more`); navigate(urlFor(parentOf(p)), true); return; }
      setErr(errText(e)); setEntries((x) => x ?? []);
    }
  }, []);
  useEffect(() => { setEntries(null); setHits(null); setQuery(""); setCursor(""); load(path); }, [path, cr?.epoch, !!cr]);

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
  const lockedRef = useRef(false); lockedRef.current = locked || entries === null;
  const uploadFiles = async (items: { file: File; rel: string }[]) => {
    if (lockedRef.current) { toast(locked ? "Unlock the drive first" : "Still opening the folder; try again in a moment"); return; }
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
    if (!qs) { setHits(null); setSearching(false); return; }
    let active = true;
    setSearching(true);
    const h = setTimeout(async () => {
      const m = /^\/(.+)\/$/.exec(qs); // /pattern/ searches by regular expression
      try { const r = await drive.search(m ? m[1] : qs, path, !!m, cursor); if (active) setHits({ q: qs, ...r }); }
      catch (e) { if (active) { setHits(null); toast(errText(e)); } }
      finally { if (active) setSearching(false); }
    }, 350);
    return () => { active = false; clearTimeout(h); };
  }, [query, path, cursor]);

  const download = async (p: string) => {
    try {
      if (cr) { // encrypted: the server can only hand out ciphertext, so the file is opened here and saved from memory
        const u = URL.createObjectURL(await (await drive.read(p)).blob());
        const a = document.createElement("a");
        a.href = u; a.download = baseName(p);
        document.body.appendChild(a); a.click(); a.remove();
        setTimeout(() => URL.revokeObjectURL(u), 60000);
        return;
      }
      startDownload((await api.link(p)).url);
    } catch (e) { toast(errText(e)); }
  };
  const open = (e: Entry | SearchHit) => (e.kind === "d" ? navigate(urlFor(e.path)) : setDialog({ t: "preview", e }));
  const [sort, setSort] = useState(loadSort);
  const sortBy = (key: SortKey) => {
    const next = { key, desc: sort.key === key ? !sort.desc : SORTS[key].desc };
    setSort(next);
    try { localStorage.setItem(SORT, `${key}:${next.desc ? "desc" : "asc"}`); } catch { /* storage blocked */ }
  };
  const ariaSort = (key: SortKey) => (sort.key !== key ? undefined : sort.desc ? "descending" : "ascending");
  const sorted = useMemo(() => (entries || []).slice().sort(compare(sort)), [entries, sort]);
  const files = useMemo(() => sorted.filter((e) => e.kind === "f"), [sorted]);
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
          <input type="search" placeholder={narrow ? "Search" : path === "/" ? "Search files" : `Search in ${baseName(path)}`} value={query} onChange={(e) => { setCursor(""); setQuery(e.target.value); }} aria-label="Search" />
        </div>
        <button aria-label="Clone a repository" title="Clone a Git repository into this folder" onClick={() => setDialog({ t: "clone" })}><Icon n="branch" /><span className="hide-phone">Clone a repository</span></button>
        <button aria-label="New folder" onClick={() => setDialog({ t: "mkdir" })}><Icon n="newfolder" /><span className="hide-phone">New folder</span></button>
        <button className="primary" onClick={() => fileInput.current?.click()}><Icon n="upload" />Upload</button>
        <input ref={fileInput} type="file" multiple hidden data-testid="file-input" onChange={(e) => { const fs = [...(e.target.files || [])]; e.target.value = ""; uploadFiles(fs.map((f) => ({ file: f, rel: f.name }))); }} />
      </div>

      <div className="crumbs-row">
        <nav className="crumbs grow" aria-label="Folder">
          <button onClick={() => navigate("/files")}>My drive</button>
          {crumbs.map((c, i) => (
            <span key={i} className="row" style={{ gap: 2 }}><span className="sep">/</span>
              <button onClick={() => navigate(urlFor("/" + crumbs.slice(0, i + 1).join("/")))}>{c}</button></span>
          ))}
        </nav>
        <button className="ghost" onClick={() => setDialog({ t: "deleted" })}><Icon n="trash" />Recently deleted</button>
      </div>

      {err && <div className="notice err" role="alert">{err} <button className="ghost" onClick={() => load()}>Retry</button></div>}
      {locked ? <Unlock onOpen={() => load()} /> : hits ? (
        <div className="card flush">
          <div className="keyrow"><b className="grow">{searching ? "Searching…" : `${hits.results.length}${hits.truncated ? "+" : ""} results for “${hits.q}”`}</b>{hits.searched != null && !searching && <span className="tiny">Searched {hits.searched.toLocaleString()} files{hits.cursor ? " on this page" : ""}</span>}<button className="ghost" onClick={() => setQuery("")}>Clear</button></div>
          {hits.results.length === 0 && !searching && <div className="empty">No matches on this page.</div>}
          {!!hits.partialReasons?.length && <div className="empty">Partial results. Some files exceed search limits or could not be read.</div>}
          {hits.cursor && <button disabled={searching} onClick={() => setCursor(hits.cursor!)}>Next page</button>}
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
          {entries === null ? <div className="empty">Loading…</div> : sorted.length === 0 && path === "/" ? (
            <GetStarted upload={() => fileInput.current?.click()} />
          ) : sorted.length === 0 ? (
            <div className="empty">
              <Icon n="upload" /><b style={{ color: "var(--ink)" }}>This folder is empty</b>
              <span>Drop files here, or use Upload.</span>
            </div>
          ) : (
            <table className="files">
              <thead><tr>
                {/* In a narrow window the date moves under the name, and its sort button moves with it. */}
                <th aria-sort={ariaSort("name")}><SortButton k="name" sort={sort} onSort={sortBy} /><SortButton k="mtime" sort={sort} onSort={sortBy} className="date-under" /></th>
                <th className="num" aria-sort={ariaSort("size")}><SortButton k="size" sort={sort} onSort={sortBy} /></th>
                <th className="num col-date" aria-sort={ariaSort("mtime")}><SortButton k="mtime" sort={sort} onSort={sortBy} /></th>
                <th className="acts"><span className="sr">Actions</span></th>
              </tr></thead>
              <tbody>
                {sorted.map((e) => (
                  <tr key={e.path} className={flash.has(e.path) ? "flash" : ""} data-path={e.path}>
                    <td style={{ maxWidth: 0, width: "100%" }}>
                      <div className="name" onClick={() => open(e)} role="button" tabIndex={0} onKeyDown={(k) => k.key === "Enter" && open(e)}>
                        <Icon n={e.kind === "d" ? "folder" : e.kind === "l" ? "link" : IMG.test(e.path) ? "image" : "file"} className={e.kind === "d" ? "folder" : ""} />
                        <div className="grow"><span>{baseName(e.path)}</span><small className="date-under">{fmtModified(e.mtime)}</small></div>
                      </div>
                    </td>
                    <td className="num">{e.kind === "f" ? fmtBytes(e.size) : ""}</td>
                    <td className="num col-date">{fmtModified(e.mtime)}</td>
                    <td className="acts">
                      <div className="menu" onClick={(x) => x.stopPropagation()}>
                        <button
                          className="icon ghost"
                          aria-label={`Actions for ${baseName(e.path)}`}
                          aria-haspopup="menu"
                          aria-expanded={menu?.entry.path === e.path}
                          onClick={(ev) => {
                            const anchor = ev.currentTarget;
                            setMenu((cur) => (cur?.entry.path === e.path ? null : { entry: e, anchor }));
                          }}
                        ><Icon n="more" /></button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      )}

      {menu && (
        <RowMenu
          entry={menu.entry}
          anchor={menu.anchor}
          onClose={closeMenu}
          onPreview={() => setDialog({ t: "preview", e: menu.entry })}
          onDownload={() => download(menu.entry.path)}
          onVersions={() => setDialog({ t: "versions", path: menu.entry.path })}
          onRename={() => setDialog({ t: "rename", e: menu.entry })}
          onMove={() => setDialog({ t: "move", e: menu.entry })}
          onDelete={() => setDialog({ t: "delete", e: menu.entry })}
        />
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

      {dialog?.t === "preview" && <Preview e={dialog.e} files={files} onOpen={(e) => setDialog({ t: "preview", e })} onClose={() => setDialog(null)} onDownload={() => download(dialog.e.path)} onVersions={() => setDialog({ t: "versions", path: dialog.e.path })} />}
      {dialog?.t === "versions" && <VersionsDialog path={dialog.path} onClose={() => setDialog(null)} onDone={() => load()} onDownload={() => download(dialog.path)} />}
      {dialog?.t === "deleted" && <DeletedDialog dir={path} onClose={() => setDialog(null)} onDone={() => load()} />}
      {dialog?.t === "mkdir" && (
        <NameDialog title="New folder" label="Folder name" initial="" action="Create" onClose={() => setDialog(null)}
          run={async (n) => { await drive.mkdir(join(path, n)); load(); }} />
      )}
      {dialog?.t === "clone" && <CloneDialog dir={path} onClose={() => setDialog(null)} onDone={() => load()} />}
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

// Starts a server-side clone and follows it until the files are in the drive.
function CloneDialog({ dir, onClose, onDone }: { dir: string; onClose: () => void; onDone: () => void }) {
  const [url, setUrl] = useState("");
  const [name, setName] = useState("");
  const [ref, setRef] = useState("");
  const [token, setToken] = useState("");
  const [job, setJob] = useState<CloneJob | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const guess = (url.trim().replace(/\/+$/, "").split("/").pop() || "").replace(/\.git$/, "");
  useEffect(() => {
    if (!job || job.state === "done" || job.state === "failed") return;
    const t = setTimeout(async () => {
      try {
        const j = await drive.cloneStatus(job.job);
        setJob(j);
        if (j.state === "done") { onDone(); toast(`Cloned ${j.files} ${j.files === 1 ? "file" : "files"} into ${baseName(j.path)}`); onClose(); }
        if (j.state === "failed") setErr(j.error || "The clone failed.");
      } catch (x) { setErr(errText(x)); }
    }, 1500);
    return () => clearTimeout(t);
  }, [job]);
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    const n = (name.trim() || guess);
    if (!/^https:\/\/\S+$/.test(url.trim())) { setErr("Enter the repository's https:// address"); return; }
    if (!validName(n)) { setErr("Folder names can't be empty or contain /"); return; }
    setErr(null);
    try { setJob(await drive.clone({ url: url.trim(), path: join(dir, n), ref: ref.trim() || undefined, token: token.trim() || undefined })); } catch (x) { setErr(errText(x)); }
  };
  const step = !job ? "" : job.phase === "downloading" ? `Downloading ${fmtBytes(job.received || 0)}`
    : job.phase === "indexing" ? `Reading objects ${job.objectsDone || 0} of ${job.objects || "?"}`
    : job.files ? `Writing ${job.filesDone || 0} of ${job.files} files` : "Starting";
  return (
    <Modal title="Clone a repository" onClose={onClose}>
      <form className="stack" onSubmit={submit}>
        <p className="muted" style={{ margin: 0 }}>The drive clones it on the server. Files and the .git folder appear in {dir === "/" ? "My drive" : baseName(dir)} when it's done; contents download when they're opened.</p>
        <label className="field">Repository address<input autoFocus placeholder="https://github.com/owner/repo" value={url} onChange={(e) => setUrl(e.target.value)} disabled={!!job} /></label>
        <label className="field">Folder name<input placeholder={guess || "repo"} value={name} onChange={(e) => setName(e.target.value)} disabled={!!job} /></label>
        <label className="field">Branch or tag (optional)<input placeholder="default branch" value={ref} onChange={(e) => setRef(e.target.value)} disabled={!!job} /></label>
        <label className="field">Access token for a private repository (optional, not stored)<input type="password" autoComplete="off" value={token} onChange={(e) => setToken(e.target.value)} disabled={!!job} /></label>
        {job && job.state !== "failed" && <div className="notice" role="status">{step}…</div>}
        {err && <div className="notice err">{err}</div>}
        <div className="acts"><button type="button" onClick={onClose}>{job && job.state !== "failed" ? "Hide" : "Cancel"}</button>
          <button className="primary" disabled={!!job && job.state !== "failed"}>Clone</button></div>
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
      if (e.kind === "d") await drive.removeTree(e.path, (n) => setWorking(`Deleting… ${n} removed`));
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

type Shown = { img?: string; text?: string; none?: string; pdf?: Uint8Array; media?: { url: string; audio: boolean; path?: string } };
// Loads what a preview shows: images, small text files, PDFs, video and audio, otherwise a reason there is none.
// `id` names the content (path, or path plus old version), so switching versions reloads. `streamPath` is the
// file's path when `read` returns its current version: video and audio then play straight from the drive.
function usePreview(name: string, size: number, id: string, read: () => Promise<Response>, streamPath?: string) {
  const [s, set] = useState<Shown | null>(null);
  const encrypted = !!useCrypt();
  useEffect(() => {
    let url: string | undefined, live = true;
    set(null);
    if (!id) return;
    const blobUrl = (b: Blob) => (url = URL.createObjectURL(b));
    (async () => {
      const isImg = IMG.test(name), isPdf = PDF.test(name), mt = mediaType(name), maybeText = TEXT.test(name) || !/\.[^/]+$/.test(name) || size < 4096;
      if (isImg && size <= 25e6) {
        const b = await (await read()).blob();
        if (live) set({ img: blobUrl(name.toLowerCase().endsWith(".svg") ? new Blob([b], { type: "image/svg+xml" }) : b) });
      } else if (mt && streamPath && !encrypted) {
        const u = (await api.link(streamPath)).url;
        if (live) set({ media: { url: u, audio: mt.startsWith("audio"), path: streamPath } });
      } else if (isPdf && size <= MEM) {
        const pdf = new Uint8Array(await (await read()).arrayBuffer());
        if (live) set({ pdf });
      } else if (mt && size <= MEM) {
        const b = await (await read()).blob();
        if (live) set({ media: { url: blobUrl(new Blob([b], { type: mt })), audio: mt.startsWith("audio") } });
      } else if (!isImg && !isPdf && !mt && maybeText && size <= 2e6) {
        const buf = new Uint8Array(await (await read()).arrayBuffer());
        if (buf.subarray(0, 8000).includes(0)) { if (live) set({ none: "This looks like a binary file." }); return; }
        if (live) set({ text: new TextDecoder().decode(buf) });
      } else if (live) set({ none: isPdf || mt ? "This file is over 100 MB, too big to preview here." : size > 2e6 ? "This file is too big to preview here." : "No preview for this kind of file." });
    })().catch((x) => live && set({ none: errText(x) }));
    return () => { live = false; if (url) URL.revokeObjectURL(url); };
  }, [id]);
  return s;
}

// A streamed file's link lasts five minutes. When the player stops with an error after that long, it gets a new
// link and carries on from the same spot; any other error means the browser can't play the file.
function Media({ m }: { m: NonNullable<Shown["media"]> }) {
  const [src, setSrc] = useState(m.url);
  const [bad, setBad] = useState(false);
  const since = useRef(Date.now()), at = useRef(0), el = useRef<HTMLMediaElement | null>(null);
  const fail = async () => {
    if (m.path && Date.now() - since.current > 30000) {
      try { at.current = el.current?.currentTime || 0; setSrc((await api.link(m.path)).url); since.current = Date.now(); return; } catch { /* shown below */ }
    }
    setBad(true);
  };
  if (bad) return <div className="empty">Your browser can't play this file. Download it to play it elsewhere.</div>;
  const props = { src, controls: true, preload: "metadata", className: "preview-media", "data-testid": "preview-media", onError: fail, onLoadedMetadata: () => { if (at.current) el.current!.currentTime = at.current; } };
  const ref = (x: HTMLMediaElement | null) => { el.current = x; };
  return m.audio ? <audio {...props} ref={ref} /> : <video {...props} ref={ref} playsInline />;
}
function PreviewBody({ s, name }: { s: Shown | null; name: string }) {
  return !s ? <div className="empty">Loading…</div> : s.img ? <img className="preview-img" src={s.img} alt={name} /> :
    s.pdf ? <Suspense fallback={<div className="empty">Loading…</div>}><PdfView data={s.pdf} /></Suspense> :
    s.media ? <Media m={s.media} /> :
    s.text != null ? <pre className="preview-text" data-testid="preview-text">{s.text}</pre> : <div className="empty">{s.none}</div>;
}

function Preview({ e, files, onOpen, onClose, onDownload, onVersions }: { e: Entry | SearchHit; files: (Entry | SearchHit)[]; onOpen: (e: Entry | SearchHit) => void; onClose: () => void; onDownload: () => void; onVersions: () => void }) {
  const s = usePreview(baseName(e.path), e.size, e.path, () => drive.read(e.path), e.path);
  const at = files.findIndex((f) => f.path === e.path);
  const prev = at > 0 ? files[at - 1] : null, next = at >= 0 && at < files.length - 1 ? files[at + 1] : null;
  useEffect(() => {
    const k = (ev: KeyboardEvent) => {
      const t = ev.target as HTMLElement | null;
      if (ev.altKey || ev.ctrlKey || ev.metaKey || ev.shiftKey || t?.closest("audio,video,input,textarea")) return;
      const to = ev.key === "ArrowLeft" ? prev : ev.key === "ArrowRight" ? next : null;
      if (to) onOpen(to);
    };
    window.addEventListener("keydown", k); return () => window.removeEventListener("keydown", k);
  }, [prev, next, onOpen]);
  return (
    <Modal title={baseName(e.path)} onClose={onClose} wide>
      <div className="row">
        {at >= 0 && <button className="icon ghost" aria-label="Previous file" disabled={!prev} onClick={() => prev && onOpen(prev)}><Icon n="back" /></button>}
        <div className="tiny grow">{fmtBytes(e.size)} · version {e.version} · {fmtDate(e.mtime)}</div>
        {at >= 0 && <button className="icon ghost" aria-label="Next file" disabled={!next} onClick={() => next && onOpen(next)}><Icon n="next" /></button>}
      </div>
      <PreviewBody s={s} name={baseName(e.path)} />
      <div className="acts"><button onClick={onVersions}><Icon n="history" />Versions</button><button className="primary" onClick={onDownload}><Icon n="download" />Download</button></div>
    </Modal>
  );
}

const who = (byName: string | null, by: string | null) => byName || (by ? `key ${by.slice(0, 6)}` : "unknown");

function VersionsDialog({ path, onClose, onDone, onDownload }: { path: string; onClose: () => void; onDone: () => void; onDownload: () => void }) {
  const [h, setH] = useState<{ current: Version | null; versions: Version[]; next: number | null } | null>(null);
  const [sel, setSel] = useState<Version | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [working, setWorking] = useState(false);
  const name = baseName(path);
  const load = async (before?: number) => {
    try {
      const r = await drive.versions(path, before);
      const more = before && h ? h.versions.concat(r.versions) : r.versions;
      setH({ ...r, versions: more }); setErr(null);
      if (!before) setSel(r.current ?? r.versions.find((v) => !v.deleted) ?? null);
    } catch (x) { setErr(errText(x)); }
  };
  useEffect(() => { load(); }, [path]);
  const rows = h ? [...(h.current ? [h.current] : []), ...h.versions] : [];
  const isCur = (v: Version | null) => !!v && v === h?.current;
  const s = usePreview(name, sel?.size ?? 0, sel ? `${sel.vid ?? "cur"}-${sel.version}` : "", () => drive.read(path, isCur(sel) ? undefined : sel!.vid), isCur(sel) ? path : undefined);
  const restore = async () => {
    if (!sel?.vid) return;
    setWorking(true);
    try {
      const e = await drive.revert(path, sel.vid, h?.current?.version);
      toast(`Restored version ${sel.version} as version ${e.version}`); onDone(); await load();
    } catch (x) { setErr(x instanceof ApiError && x.errno === "ECONFLICT" ? "The file changed meanwhile. Look again and retry." : errText(x)); load(); }
    setWorking(false);
  };
  const saveOld = async () => {
    try {
      const u = URL.createObjectURL(await (await drive.read(path, sel!.vid)).blob());
      const a = document.createElement("a"); a.href = u; a.download = name; document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(u), 10000);
    } catch (x) { toast(errText(x)); }
  };
  return (
    <Modal title={`Versions of ${name}`} onClose={onClose} wide>
      {err && <div className="notice err" role="alert">{err}</div>}
      {!h ? <div className="empty">Loading…</div> : (
        <div className="versions">
          <div className="card flush vlist" role="list" aria-label="Versions">
            {rows.map((v) => (
              <button key={`${v.vid ?? "cur"}-${v.version}-${v.saved}`} role="listitem" className={"vrow" + (v === sel ? " on" : "")} data-version={v.version}
                aria-current={v === sel} disabled={!!v.deleted} onClick={() => setSel(v)}>
                <span className="grow">
                  <span className="vtime">{fmtWhen(v.saved)}</span>
                  <span className="tiny">{v.deleted ? `deleted by ${who(v.byName, v.by)}` : `v${v.version} · ${fmtBytes(v.size)} · ${who(v.byName, v.by)}`}</span>
                </span>
                {isCur(v) && <span className="pill ok">Current</span>}
                {v.how === "merge" && <span className="pill accent">Merged</span>}
                {v.how === "restore" && <span className="pill">Restored</span>}
                {v.deleted && <span className="pill danger">Deleted</span>}
              </button>
            ))}
            {rows.length === 0 && <div className="empty small">No history for this file.</div>}
            {h.next != null && <button className="ghost vmore" onClick={() => load(h.next!)}>Show older</button>}
          </div>
          <div className="stack vpane">
            {sel ? <>
              <div className="tiny">{isCur(sel) ? "Current version" : `Version ${sel.version}, saved ${fmtWhen(sel.saved)}`} · {fmtBytes(sel.size)}</div>
              <PreviewBody s={s} name={name} />
              <div className="acts">
                <button onClick={isCur(sel) ? onDownload : saveOld}><Icon n="download" />Download</button>
                {!isCur(sel) && <button className="primary" disabled={working} onClick={restore}><Icon n="undo" />{working ? "Restoring…" : "Restore"}</button>}
              </div>
            </> : <div className="empty small">Pick a version to see it.</div>}
          </div>
        </div>
      )}
    </Modal>
  );
}

function DeletedDialog({ dir, onClose, onDone }: { dir: string; onClose: () => void; onDone: () => void }) {
  const [files, setFiles] = useState<Deleted[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [working, setWorking] = useState<string | null>(null);
  const [sure, setSure] = useState<string | null>(null); // the path (or "all") whose second click deletes it for good
  useEffect(() => { drive.deleted(dir).then((r) => setFiles(r.files), (x) => { setErr(errText(x)); setFiles([]); }); }, [dir]);
  const rel = (p: string) => (dir === "/" ? p.slice(1) : p.slice(dir.length + 1));
  const undelete = async (f: Deleted) => {
    setWorking(f.path);
    try { await drive.undelete(f.path); setFiles((x) => x!.filter((y) => y.path !== f.path)); onDone(); toast(`Brought back ${baseName(f.path)}`); }
    catch (x) { setErr(errText(x)); }
    setWorking(null);
  };
  // Deletes the history of one file or of everything listed here for good, so the space is free at once.
  const forever = async (key: string, path: string) => {
    if (sure !== key) { setSure(key); return; }
    setWorking(key); setSure(null);
    try { await drive.emptyDeleted(path); setFiles((x) => (key === "all" ? [] : x!.filter((y) => y.path !== path))); onDone(); toast(key === "all" ? "Emptied recently deleted" : `Deleted ${baseName(path)} for good`); }
    catch (x) { setErr(errText(x)); }
    setWorking(null);
  };
  return (
    <Modal title="Recently deleted" onClose={onClose}>
      <p className="muted small">Files deleted from {dir === "/" ? "My drive" : baseName(dir)} and its folders in the last 30 days.</p>
      {err && <div className="notice err" role="alert">{err}</div>}
      <div className="card flush" style={{ maxHeight: "55vh", overflow: "auto" }}>
        {files === null ? <div className="empty">Loading…</div> : files.length === 0 ? <div className="empty small">Nothing deleted here lately.</div> :
          files.map((f) => (
            <div key={f.path} className="keyrow drow" data-deleted={f.path}>
              <Icon n={IMG.test(f.path) ? "image" : "file"} />
              <div className="grow">
                <div style={{ overflowWrap: "anywhere" }}>{rel(f.path)}</div>
                <div className="tiny">{fmtWhen(f.deletedAt)} · {fmtBytes(f.size)} · {who(f.byName, f.by)}</div>
              </div>
              <button disabled={!!working} onClick={() => undelete(f)}><Icon n="undo" />{working === f.path ? "Undeleting…" : "Undelete"}</button>
              <button className="ghost" disabled={!!working} aria-label={sure === f.path ? "Confirm delete forever" : "Delete forever"} title="Delete forever, can't be undone" onClick={() => forever(f.path, f.path)}>{working === f.path ? "…" : sure === f.path ? "Sure?" : <Icon n="trash" />}</button>
            </div>
          ))}
      </div>
      {files !== null && files.length > 0 && (
        <div className="acts">
          <button className="ghost" disabled={!!working} onClick={() => forever("all", dir)}><Icon n="trash" />{working === "all" ? "Emptying…" : sure === "all" ? "Sure? Can't be undone" : "Empty recently deleted"}</button>
        </div>
      )}
    </Modal>
  );
}

// Shown only when the whole drive is empty, so a new account sees what to do next.
function GetStarted({ upload }: { upload: () => void }) {
  return (
    <div className="getstart" data-testid="get-started">
      <div className="stack" style={{ gap: 4 }}>
        <h2>Get started</h2>
        <p className="muted small">Your drive is empty. Mount it, connect an agent, or add a few files.</p>
      </div>
      <ol>
        <li>
          <span className="n" aria-hidden="true">1</span>
          <div className="grow">
            <b>Mount it on your computer</b>
            <p className="muted small">It appears as a normal folder at <code>~/remoteSSD</code> on Mac and Linux.</p>
          </div>
          <Link to="/connect?tab=mount" className="btn"><Icon n="files" />Mount</Link>
        </li>
        <li>
          <span className="n" aria-hidden="true">2</span>
          <div className="grow">
            <b>Connect an agent</b>
            <p className="muted small">Claude, Cursor and other MCP apps sign in with your email. For servers and scripts, make an <Link to="/keys">agent key</Link>.</p>
          </div>
          <Link to="/connect?tab=mcp" className="btn"><Icon n="plug" />Connect</Link>
        </li>
        <li>
          <span className="n" aria-hidden="true">3</span>
          <div className="grow">
            <b>Or drop files here</b>
            <p className="muted small">Drag files onto this page, or use Upload.</p>
          </div>
          <button onClick={upload}><Icon n="upload" />Upload</button>
        </li>
      </ol>
    </div>
  );
}

function RowMenu({ entry, anchor, onClose, onPreview, onDownload, onVersions, onRename, onMove, onDelete }: {
  entry: Entry;
  anchor: HTMLElement;
  onClose: () => void;
  onPreview: () => void;
  onDownload: () => void;
  onVersions: () => void;
  onRename: () => void;
  onMove: () => void;
  onDelete: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ top: number; left: number; ready: boolean }>({ top: 0, left: 0, ready: false });

  useLayoutEffect(() => {
    const el = ref.current;
    if (el) {
      const r = anchor.getBoundingClientRect();
      const m = el.getBoundingClientRect();
      const pad = 8;
      const gap = 4;
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const left = Math.max(pad, Math.min(r.right - m.width, vw - m.width - pad));
      let top = r.bottom + gap;
      if (top + m.height > vh - pad && r.top - gap - m.height >= pad) {
        top = r.top - gap - m.height;
      } else if (top + m.height > vh - pad) {
        top = Math.max(pad, vh - m.height - pad);
      }
      setPos({ top, left, ready: true });
    }
    const onDown = (ev: MouseEvent) => {
      const t = ev.target as Node | null;
      if (ref.current?.contains(t) || anchor.contains(t)) return;
      onClose();
    };
    const onKey = (ev: KeyboardEvent) => { if (ev.key === "Escape") onClose(); };
    const onScroll = (ev: Event) => {
      if (ref.current && ev.target instanceof Node && ref.current.contains(ev.target)) return;
      onClose();
    };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", onClose);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", onClose);
    };
  }, [anchor, onClose]);

  return createPortal(
    <div
      ref={ref}
      className="pop"
      role="menu"
      style={{ top: pos.top, left: pos.left, visibility: pos.ready ? "visible" : "hidden" }}
      onClick={(x) => { x.stopPropagation(); onClose(); }}
    >
      {entry.kind === "f" && <button role="menuitem" onClick={onPreview}><Icon n="eye" />Preview</button>}
      {entry.kind === "f" && <button role="menuitem" onClick={onDownload}><Icon n="download" />Download</button>}
      {entry.kind === "f" && <button role="menuitem" onClick={onVersions}><Icon n="history" />Versions</button>}
      <button role="menuitem" onClick={onRename}><Icon n="edit" />Rename</button>
      <button role="menuitem" onClick={onMove}><Icon n="move" />Move</button>
      <button role="menuitem" className="danger" onClick={onDelete}><Icon n="trash" />Delete</button>
    </div>,
    document.body,
  );
}
