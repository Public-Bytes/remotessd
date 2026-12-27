import { useEffect, useState } from "react";
import { drive } from "./api";
import { Icon } from "./ui";

// Folder browser used wherever a person picks a folder for an agent (the agent approval page and the new
// key dialog): the subfolders of `folder`, read with the person's session like the Files screen. If the
// listing fails (say an encrypted drive this browser hasn't unlocked), a path can be typed instead.
export function FolderPicker({ folder, onChange, empty, testid }: {
  folder: string; onChange: (f: string) => void; empty: string; testid: string;
}) {
  const [dirs, setDirs] = useState<string[] | null>(null);
  const [listErr, setListErr] = useState(false);
  useEffect(() => {
    let live = true;
    setDirs(null);
    drive.list(folder).then(
      (r) => { if (live) { setListErr(false); setDirs(r.entries.filter((e) => e.kind === "d").map((e) => e.path.split("/").pop() || e.path).sort((a, b) => a.localeCompare(b))); } },
      () => { if (live) setListErr(true); },
    );
    return () => { live = false; };
  }, [folder]);
  if (listErr) return <label className="field">Folder<input autoFocus value={folder} onChange={(e) => onChange(e.target.value)} placeholder="/projects/site" data-testid={testid + "-folder"} /></label>;
  const into = (name: string) => onChange((folder === "/" ? "" : folder) + "/" + name);
  const up = () => onChange(folder.split("/").slice(0, -1).join("/") || "/");
  return (
    <div className="picker" data-testid={testid + "-picker"}>
      <div className="where"><button type="button" className="icon ghost" aria-label="Up one folder" onClick={up} disabled={folder === "/"}><Icon n="back" /></button>
        <code>{folder}</code></div>
      <ul>
        {dirs === null && <li className="muted small">Loading folders…</li>}
        {dirs && dirs.length === 0 && <li className="muted small">No folders inside. {empty} <code>{folder}</code>.</li>}
        {dirs && dirs.map((n) => <li key={n}><button type="button" onClick={() => into(n)}><Icon n="folder" className="folder" /><span>{n}</span></button></li>)}
      </ul>
    </div>
  );
}
