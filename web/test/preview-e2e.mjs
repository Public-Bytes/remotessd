// Headless browser test of file previews in the web app: PDF (every page, zoom, an old version), image, text,
// video and audio, and the previous and next arrows. Runs at desktop and iPhone sizes (portrait and landscape).
//   APP=https://... TEST_KEY=... [ADMIN_KEY=...] [BROWSER=chromium|webkit] [COMBO=desktop|iphone-portrait|iphone-landscape] [SHOTS=dir] [CHROME=/path/to/chrome] node test/preview-e2e.mjs
// ADMIN_KEY (the deployment's admin key) erases the test accounts afterwards; without it they are left in place.
// A browser that can't play a video format must say so: the test checks the player or the message, whichever
// matches what the browser reports through canPlayType.
import * as pw from "playwright";
import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const APP = process.env.APP, TEST_KEY = process.env.TEST_KEY, ADMIN_KEY = process.env.ADMIN_KEY;
const SHOTS = process.env.SHOTS || "screens", BROWSER = process.env.BROWSER || "chromium";
if (!APP || !TEST_KEY) { console.error("set APP and TEST_KEY"); process.exit(2); }
mkdirSync(SHOTS, { recursive: true });
const fx = (n) => readFileSync(join(dirname(fileURLToPath(import.meta.url)), "fixtures", n));
const HELLO = "The quick brown fox jumps over the lazy dog.\nremoteSSD preview test\n";
// Names sort in this order, so the arrows visit them in this order.
const FILES = ["/a-notes.txt", "/b-picture.png", "/c-doc.pdf", "/d-clip.mp4", "/e-clip.webm", "/f-sound.mp3", "/g-broken.pdf", "/h-fake.mp4", "/i-locked.pdf", "/j-long.pdf"];

// A plain PDF of `n` pages, each with a black box and some text. With `locked` it names an encryption
// dictionary whose password check fails, which is how a password-protected PDF looks to a reader.
function makePdf(n, locked) {
  const o = [null, "<< /Type /Catalog /Pages 2 0 R >>", `<< /Type /Pages /Count ${n} /Kids [${Array.from({ length: n }, (_, i) => `${4 + i * 2} 0 R`).join(" ")}] >>`, "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"];
  for (let i = 0; i < n; i++) {
    const c = `0 g 50 600 200 80 re f BT /F1 24 Tf 50 500 Td (Page ${i + 1}) Tj ET`;
    o.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${5 + i * 2} 0 R /Resources << /Font << /F1 3 0 R >> >> >>`, `<< /Length ${c.length} >>\nstream\n${c}\nendstream`);
  }
  if (locked) o.push(`<< /Filter /Standard /V 1 /R 2 /O <${"ab".repeat(32)}> /U <${"cd".repeat(32)}> /P -4 >>`);
  let out = "%PDF-1.4\n"; const at = [];
  o.forEach((x, i) => { if (!i) return; at[i] = out.length; out += `${i} 0 obj\n${x}\nendobj\n`; });
  const xref = out.length;
  out += `xref\n0 ${o.length}\n0000000000 65535 f \n` + at.slice(1).map((a) => String(a).padStart(10, "0") + " 00000 n \n").join("");
  return Buffer.from(out + `trailer\n<< /Size ${o.length} /Root 1 0 R${locked ? ` /Encrypt ${o.length - 1} 0 R /ID [<${"01".repeat(16)}> <${"01".repeat(16)}>]` : ""} >>\nstartxref\n${xref}\n%%EOF\n`);
}

let failed = 0;
const check = (name, ok, extra = "") => { if (!ok) failed++; console.log(`${ok ? "PASS" : "FAIL"} ${name}${extra ? " (" + extra + ")" : ""}`); };
const j = async (m, p, tok, body, x = {}) => (await fetch(APP + p, { method: m, headers: { "content-type": "application/json", ...(tok ? { authorization: `Bearer ${tok}` } : {}), ...x }, body: body ? JSON.stringify(body) : undefined })).json();
const signIn = async (email) => {
  const r = await j("POST", "/api/auth/request", null, { email, captcha: "XXXX.DUMMY.TOKEN.XXXX" }, { "x-test-key": TEST_KEY });
  return (await j("POST", "/api/auth/verify", null, { token: new URL(r.testLink).searchParams.get("token") }, { "x-test-key": TEST_KEY })).session;
};
const put = async (tok, path, data) => {
  const r = await fetch(`${APP}/d/-/write?path=${encodeURIComponent(path)}`, { method: "POST", headers: { authorization: `Bearer ${tok}` }, body: data });
  if (!r.ok) throw new Error(`write ${path}: ${r.status} ${await r.text()}`);
};
const poll = async (f, ms = 15000) => { for (const end = Date.now() + ms; ;) { if (await f().catch(() => false)) return true; if (Date.now() > end) return false; await new Promise((r) => setTimeout(r, 150)); } };

const COMBOS = [
  { name: "desktop", viewport: { width: 1280, height: 800 }, dpr: 1 },
  { name: "iphone-portrait", viewport: { width: 390, height: 844 }, dpr: 3, mobile: true },
  { name: "iphone-landscape", viewport: { width: 844, height: 390 }, dpr: 3, mobile: true },
].filter((c) => !process.env.COMBO || c.name === process.env.COMBO);
const type = BROWSER === "webkit" ? pw.webkit : pw.chromium;
const accounts = [];
const browser = await type.launch(process.env.CHROME ? { executablePath: process.env.CHROME, args: ["--no-sandbox"] } : {});

async function run({ name, viewport, dpr, mobile }) {
  const t = (s) => `[${BROWSER} ${name}] ${s}`;
  const email = `preview-${BROWSER}-${name}-${Date.now().toString(36)}@example.com`;
  const tok = await signIn(email);
  accounts.push(tok.split("_")[1]);
  await put(tok, FILES[0], HELLO);
  await put(tok, FILES[1], fx("sample.png"));
  await put(tok, FILES[2], fx("sample.pdf")); // 6 pages, saved first so it becomes the old version
  await put(tok, FILES[2], fx("sample2.pdf")); // 2 pages
  await put(tok, FILES[3], fx("sample.mp4"));
  await put(tok, FILES[4], fx("sample.webm"));
  await put(tok, FILES[5], fx("sample.mp3")); // two versions: an old version can't stream, so it plays from a copy read into the page
  await put(tok, FILES[5], Buffer.concat([fx("sample.mp3"), Buffer.alloc(100)]));
  await put(tok, FILES[6], "this is not a PDF\n");
  await put(tok, FILES[7], Buffer.alloc(3000, 7));
  await put(tok, FILES[8], makePdf(1, true));
  await put(tok, FILES[9], makePdf(300));

  const ctx = await browser.newContext({ viewport, deviceScaleFactor: dpr, isMobile: !!mobile, hasTouch: !!mobile, colorScheme: name === "desktop" ? "dark" : "light" });
  await ctx.addInitScript(([s, e]) => { localStorage.setItem("remotessd_session", s); localStorage.setItem("remotessd_email", e); }, [tok, email]);
  const page = await ctx.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  page.on("console", (m) => m.type() === "error" && !/status of (404|401|503)/.test(m.text()) && errors.push(m.text()));
  const shot = (s) => page.screenshot({ path: `${SHOTS}/${BROWSER}-${name}-${s}.png` });
  const open = async (p) => { await page.locator(`tr[data-path="${p}"] .name`).click(); await page.locator(".modal").waitFor(); };
  const title = () => page.locator(".modal h2").first().textContent();
  const next = () => page.getByRole("button", { name: "Next file" }).click();
  const pdfPages = () => page.locator(".pdf-page").count();
  const canvasReady = (pg) => page.locator(`.pdf-page[data-page="${pg}"] canvas`).evaluate((c) => {
    const d = c.getContext("2d").getImageData(0, 0, c.width, c.height).data;
    for (let i = 0; i < d.length; i += 4) if (d[i] < 200) return true; // a drawn pixel that isn't white
    return false;
  }).catch(() => false);
  const fits = async (sel) => {
    const b = await page.locator(sel).boundingBox();
    return !!b && b.x >= 0 && b.y >= 0 && b.x + b.width <= viewport.width + 1 && b.y + b.height <= viewport.height + 1 && b.height > 100;
  };

  try {
    await page.goto(APP + "/files");
    await page.locator(`tr[data-path="${FILES[0]}"]`).waitFor();

    // text, then an arrow to the image
    await open(FILES[0]);
    check(t("text previews"), (await page.getByTestId("preview-text").textContent()) === HELLO);
    check(t("first file has no previous"), await page.getByRole("button", { name: "Previous file" }).isDisabled());
    await shot("1-text");
    await page.keyboard.press("ArrowRight");
    await page.locator("img.preview-img").waitFor();
    check(t("right arrow key opens the next file, an image"), (await title()) === "b-picture.png" && await poll(() => page.locator("img.preview-img").evaluate((i) => i.naturalWidth === 320)));
    await shot("2-image");

    // PDF: every page, drawn, sharp for the screen, zoom
    await next();
    await page.locator(".pdf-page").first().waitFor();
    check(t("next button opens the PDF"), (await title()) === "c-doc.pdf");
    check(t("PDF lists both pages"), (await pdfPages()) === 2 && (await page.locator(".pdf-bar").textContent()).includes("2 pages"));
    check(t("PDF page 1 is drawn"), await poll(() => canvasReady(1)));
    const cw = await page.locator(".pdf-page canvas").first().evaluate((c) => ({ px: c.width, css: c.getBoundingClientRect().width }));
    check(t("PDF canvas has the screen's pixel density"), cw.px >= cw.css * dpr * 0.95 && cw.px <= cw.css * dpr * 1.05, `${cw.px}px for ${Math.round(cw.css)} css px at ${dpr}x`);
    const box = await page.locator(".preview-pdf").boundingBox(), pg = await page.locator(".pdf-page").first().boundingBox();
    check(t("PDF page fits the preview width"), Math.abs(pg.width - (box.width - 16)) < 3, `${Math.round(pg.width)} of ${Math.round(box.width)}`);
    check(t("PDF preview is on screen"), await fits(".modal"));
    await shot("3-pdf");
    await page.getByRole("button", { name: "Zoom in" }).click();
    check(t("zoom in widens the pages"), await poll(async () => (await page.locator(".pdf-page").first().boundingBox()).width > pg.width * 1.2));
    check(t("zoomed page is drawn again"), await poll(() => canvasReady(1)));
    await shot("4-pdf-zoomed");
    await page.getByRole("button", { name: "Zoom out" }).click();
    await page.getByRole("button", { name: "Zoom out" }).click();
    check(t("zoom out narrows the pages"), await poll(async () => (await page.locator(".pdf-page").first().boundingBox()).width < pg.width * 0.9));

    // old version of the PDF in Versions (6 pages)
    await page.getByRole("button", { name: "Versions" }).click();
    await page.locator(".modal .vrow").nth(1).waitFor();
    check(t("Versions previews the current PDF"), await poll(async () => (await pdfPages()) === 2));
    await page.locator(".modal .vrow").nth(1).click();
    check(t("Versions previews the old PDF, all 6 pages"), await poll(async () => (await pdfPages()) === 6));
    check(t("old PDF page 1 is drawn"), await poll(() => canvasReady(1)));
    check(t("Versions has no file arrows"), (await page.getByRole("button", { name: "Next file" }).count()) === 0);
    await shot("5-pdf-version");
    await page.getByRole("button", { name: "Close" }).click();

    // video and audio: the player loads when the browser knows the format, otherwise a plain message
    await open(FILES[2]);
    for (const [p, mime, secs] of [[FILES[3], 'video/mp4; codecs="avc1.42E01E, mp4a.40.2"', 2], [FILES[4], 'video/webm; codecs="vp8"', 2], [FILES[5], "audio/mpeg", 3]]) {
      await next();
      await poll(() => page.evaluate(() => !!document.querySelector("[data-testid=preview-media]") || /can't play/.test(document.querySelector(".modal .empty")?.textContent || "")));
      const can = await page.evaluate((m) => !!document.createElement(m.startsWith("audio") ? "audio" : "video").canPlayType(m), mime);
      if (can) {
        const ok = await poll(() => page.getByTestId("preview-media").evaluate((m, s) => m.readyState >= 1 && Math.abs(m.duration - s) < 0.8, secs), 20000);
        check(t(`${p.slice(1)} plays`), ok, `duration ${await page.getByTestId("preview-media").evaluate((m) => m.duration).catch(() => "none")}`);
        if (p === FILES[3] || p === FILES[4]) check(t(`${p.slice(1)} shows a controls bar and fits`), (await page.getByTestId("preview-media").evaluate((m) => m.controls)) && await fits(".modal"));
      } else {
        check(t(`${p.slice(1)}: unsupported format shows a message`), await poll(async () => /can't play/.test(await page.locator(".modal .empty").textContent())));
      }
      await shot(`6-${p.slice(1, 7)}`);
    }
    if (name === "desktop") {
      // A streamed file's link lasts five minutes. Here the clock jumps a minute ahead and the next request for
      // the file fails, as an expired link does: the player must ask for a new link and load again.
      const before = await page.getByTestId("preview-media").getAttribute("src");
      await page.evaluate(() => { const now = Date.now; Date.now = () => now() + 60000; });
      let n = 0;
      await page.route(/\/d\/-\/read\?/, (r) => (n++ === 0 ? r.fulfill({ status: 401, contentType: "application/json", body: '{"errno":"EAUTH"}' }) : r.continue()));
      await page.getByTestId("preview-media").evaluate((m) => m.load());
      check(t("an expired link is replaced and the audio loads again"), await poll(() => page.getByTestId("preview-media").evaluate((m, b) => m.getAttribute("src") !== b && m.readyState >= 1, before)) && (await page.locator(".modal .empty").count()) === 0);
      await page.unroute(/\/d\/-\/read\?/);
    }

    // files the browser can't show get a plain message, and the arrows still work
    await next();
    check(t("a broken PDF shows a message"), await poll(async () => /can't be shown/.test(await page.locator(".modal .empty").textContent())));
    await next();
    check(t("a video the browser can't decode shows a message"), await poll(async () => /can't play/.test(await page.locator(".modal .empty").textContent())));
    await shot("7-cant-play");
    await next();
    check(t("a password-protected PDF says so"), await poll(async () => /needs a password/.test(await page.locator(".modal .empty").textContent())));
    await shot("8-locked");

    // a 300-page PDF: pages draw as they scroll into view, and the ones scrolled away give their canvas back
    await next();
    await page.locator(".pdf-page").first().waitFor();
    check(t("a 300-page PDF lists every page"), (await pdfPages()) === 300 && (await page.locator(".pdf-bar").textContent()).includes("300 pages"));
    check(t("the first page is drawn at once"), await poll(() => canvasReady(1)));
    const canvases = () => page.locator(".pdf-page canvas").count();
    check(t("only the pages near the screen have a canvas"), (await canvases()) <= 12, `${await canvases()} canvases`);
    await page.locator(".preview-pdf").evaluate((e) => { e.scrollTop = e.scrollHeight; });
    check(t("scrolling to the end draws the last page"), await poll(() => canvasReady(300)));
    check(t("pages scrolled away are released"), await poll(async () => (await page.locator('.pdf-page[data-page="1"] canvas').count()) === 0 && (await canvases()) <= 12), `${await canvases()} canvases`);
    await shot("9-long-pdf-end");
    check(t("last file has no next"), await page.getByRole("button", { name: "Next file" }).isDisabled());
    await page.keyboard.press("ArrowLeft");
    check(t("left arrow key goes back one file"), await poll(async () => (await title()) === "i-locked.pdf"));

    check(t("Download stays available"), await page.getByRole("button", { name: "Download" }).isVisible());
    await page.getByRole("button", { name: "Close" }).click();

    // an old version of an audio file plays from a copy read into the page
    await open(FILES[5]);
    await page.getByRole("button", { name: "Versions" }).click();
    await page.locator(".modal .vrow").nth(1).waitFor();
    await page.locator(".modal .vrow").nth(1).click();
    check(t("Versions plays an old audio version"), await poll(() => page.getByTestId("preview-media").evaluate((m) => m.src.startsWith("blob:") && m.readyState >= 1 && Math.abs(m.duration - 3) < 0.8)));
    await shot("10-audio-version");
    await page.getByRole("button", { name: "Close" }).click();
    check(t("no page errors or CSP violations"), errors.length === 0, errors.slice(0, 3).join(" | ").slice(0, 400));
  } catch (e) {
    await shot("zz-failure").catch(() => {});
    check(t("test ran to the end"), false, String(e).split("\n")[0].slice(0, 300));
  }
  await ctx.close();
}

try {
  for (const c of COMBOS) await run(c);
} finally {
  await browser.close();
  if (ADMIN_KEY) {
    for (const drive of accounts) {
      await j("POST", "/api/admin/accounts/delete", null, { drive, confirm: drive }, { "x-admin-key": ADMIN_KEY });
      let state = "";
      for (let i = 0; i < 120 && state !== "done"; i++) { state = (await j("GET", "/api/admin/accounts/delete?drive=" + drive, null, null, { "x-admin-key": ADMIN_KEY })).state; if (state !== "done") await new Promise((r) => setTimeout(r, 1000)); }
      console.log(`erased ${drive}: ${state}`);
    }
  } else console.log("test accounts left in place:", accounts.join(" "));
}
process.exit(failed ? 1 : 0);
