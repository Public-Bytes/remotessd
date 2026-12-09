import { memo, useEffect, useState } from "react";
import { getDocument, GlobalWorkerOptions, type PDFDocumentProxy } from "pdfjs-dist/legacy/build/pdf.mjs";
import workerUrl from "pdfjs-dist/legacy/build/pdf.worker.min.mjs?url";
import { Icon } from "./ui";

// Loaded on demand (React.lazy in Files.tsx), so pdf.js is a separate file that only downloads when a PDF is opened.
GlobalWorkerOptions.workerSrc = workerUrl;

const ZOOMS = [0.5, 0.75, 1, 1.25, 1.5, 2, 3, 4];
const MAX_PIXELS = 16e6; // Safari refuses a canvas bigger than about this

// One page. Its canvas exists only while the page is near the screen, so a long PDF doesn't hold every page in memory.
const Page = memo(function Page({ doc, n, w, r0, root }: { doc: PDFDocumentProxy; n: number; w: number; r0: number; root: HTMLElement | null }) {
  const [box, setBox] = useState<HTMLDivElement | null>(null);
  const [cv, setCv] = useState<HTMLCanvasElement | null>(null);
  const [near, setNear] = useState(false);
  const [r, setR] = useState(r0); // height over width, known once the page is read
  useEffect(() => {
    if (!box || !root) return;
    const io = new IntersectionObserver(([x]) => setNear(x.isIntersecting), { root, rootMargin: "150% 0px" });
    io.observe(box);
    return () => io.disconnect();
  }, [box, root]);
  useEffect(() => {
    if (!cv || !w) return;
    let live = true, cancel: (() => void) | undefined;
    (async () => {
      const page = await doc.getPage(n);
      const v1 = page.getViewport({ scale: 1 });
      const ratio = v1.height / v1.width;
      if (!live) return;
      setR(ratio);
      const dpr = Math.min(devicePixelRatio || 1, Math.sqrt(MAX_PIXELS / (w * w * ratio)));
      const v = page.getViewport({ scale: (w / v1.width) * dpr });
      cv.width = Math.floor(v.width); cv.height = Math.floor(v.height);
      const task = page.render({ canvas: cv, canvasContext: cv.getContext("2d")!, viewport: v });
      cancel = () => { task.cancel(); page.cleanup(); };
      await task.promise;
    })().catch(() => {}); // a render cancelled by scrolling away or zooming
    return () => { live = false; cancel?.(); };
  }, [cv, w, doc, n]);
  return (
    <div ref={setBox} className="pdf-page" style={{ width: w, height: w * r }} data-page={n}>
      {near && <canvas ref={setCv} />}
    </div>
  );
});

export default function PdfView({ data }: { data: Uint8Array }) {
  const [doc, setDoc] = useState<PDFDocumentProxy | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [zoom, setZoom] = useState(2); // index into ZOOMS: 100%, so a page fits the width
  const [root, setRoot] = useState<HTMLDivElement | null>(null);
  const [cw, setCw] = useState(0);
  const [r0, setR0] = useState(1.3);
  useEffect(() => {
    const task = getDocument({ data });
    task.promise.then(async (d) => {
      const v = (await d.getPage(1)).getViewport({ scale: 1 });
      setR0(v.height / v.width); setDoc(d);
    }, (x) => setMsg(x?.name === "PasswordException" ? "This PDF needs a password. Download it to open it elsewhere." : "This PDF can't be shown. Download it to open it elsewhere."));
    return () => { task.destroy(); };
  }, [data]);
  useEffect(() => {
    if (!root) return;
    const ro = new ResizeObserver(() => setCw(root.clientWidth));
    ro.observe(root);
    return () => ro.disconnect();
  }, [root]);
  if (msg) return <div className="empty">{msg}</div>;
  if (!doc) return <div className="empty">Loading…</div>;
  const w = Math.max(0, cw - 16) * ZOOMS[zoom];
  return (
    <>
      <div className="row pdf-bar">
        <button className="icon ghost" aria-label="Zoom out" disabled={zoom === 0} onClick={() => setZoom(zoom - 1)}><Icon n="minus" /></button>
        <span className="tiny" aria-live="polite">{Math.round(ZOOMS[zoom] * 100)}%</span>
        <button className="icon ghost" aria-label="Zoom in" disabled={zoom === ZOOMS.length - 1} onClick={() => setZoom(zoom + 1)}><Icon n="plus" /></button>
        <span className="tiny grow">{doc.numPages} {doc.numPages === 1 ? "page" : "pages"}</span>
      </div>
      <div ref={setRoot} className="preview-pdf" data-testid="preview-pdf">
        {w > 0 && Array.from({ length: doc.numPages }, (_, i) => <Page key={i} doc={doc} n={i + 1} w={w} r0={r0} root={root} />)}
      </div>
    </>
  );
}
