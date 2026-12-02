// Checks the packaged app's update check end to end: it reads the feed from a local release host,
// checks the feed's signature with the key built into the app, and only then starts the download.
//
//   APP_PATH     path of remoteSSD.app (packaged: the updater is off in a development run)
//   FEED         a latest-mac.yml with a newer version than the app, signed for desktop/mac/latest-mac.yml
//                with the release key (FEED.sig next to it), e.g. by release/sign.mjs
//   PLAYWRIGHT   path of the playwright package
//
// The host answers 404 for the update itself, so nothing is installed; a request for it (or its
// blockmap) shows the app accepted the feed.
import { readFileSync, mkdtempSync, realpathSync } from "node:fs";
import { generateKeyPairSync, sign } from "node:crypto";
import { createRequire } from "node:module";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

const require = createRequire(import.meta.url);
const { _electron: electron } = require(process.env.PLAYWRIGHT || "playwright");
const { APP_PATH, FEED } = process.env;
const feed = readFileSync(FEED), sig = readFileSync(`${FEED}.sig`, "utf8").trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const { privateKey: otherKey } = generateKeyPairSync("ed25519");
const otherSig = sign(null, Buffer.concat([Buffer.from("remotessd-release desktop/mac/latest-mac.yml\n"), feed]), otherKey).toString("base64");

let serve = null; const requests = [];
const srv = createServer((req, res) => {
  requests.push(req.url); if (process.env.DEBUG) console.log(new Date().toISOString(), "GET", req.url);
  const body = serve?.[req.url.replace(/\?.*$/, "")];
  if (body === undefined) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, { "content-type": "text/plain" }); res.end(body);
});
await new Promise((r) => srv.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${srv.address().port}/releases`;
const yml = "/releases/desktop/mac/latest-mac.yml";

// Runs the app against one release host; returns "downloading", the update-check error, or "nothing".
async function run(files) {
  serve = files; requests.length = 0;
  const home = realpathSync(mkdtempSync(join(tmpdir(), "rssd-update-")));
  const lines = [];
  const app = await electron.launch({
    executablePath: join(APP_PATH, "Contents", "MacOS", "remoteSSD"), timeout: 60000,
    args: [`--user-data-dir=${join(home, "userData")}`],
    env: { ...process.env, HOME: home, REMOTESSD_RELEASES: base, REMOTESSD_NO_KEYRING: "1", REMOTESSD_MOUNT_DIR: join(home, "remoteSSD") },
  });
  const proc = app.process();
  proc.stdout.on("data", (b) => lines.push(...b.toString().split("\n")));
  // stdout reaches the pipe in blocks, so the app's log is read after it has quit.
  let downloading = false;
  for (let i = 0; i < (Number(process.env.WAIT_S) || 30) * 5; i++) {
    if (requests.some((u) => !u.startsWith(yml))) { downloading = true; break; }
    await sleep(200);
  }
  await app.evaluate(({ app }) => app.quit()).catch(() => {});
  if (proc.exitCode === null) await Promise.race([new Promise((r) => proc.once("exit", r)), sleep(10000)]);
  if (proc.exitCode === null && proc.signalCode === null) proc.kill();
  if (process.env.DEBUG) console.log(lines.filter(Boolean).join("\n"));
  const err = lines.find((l) => / update check: /.test(l));
  const out = downloading ? "downloading" : err ? err.replace(/^.* update check: /, "") : "nothing";
  return out;
}

const results = [];
const check = (name, ok, extra) => { results.push(ok); console.log(`${ok ? "PASS" : "FAIL"} ${name}: ${extra}`); };
try {
  let r = await run({ [yml]: feed, [`${yml}.sig`]: sig });
  check("a feed signed with the release key is accepted and the update downloads", r === "downloading", `${r}; ${requests.join(" ")}`);
  r = await run({ [yml]: Buffer.concat([feed, Buffer.from("# changed\n")]), [`${yml}.sig`]: sig });
  check("a feed changed after signing is refused", r !== "downloading" && /signature|refused/.test(r), r);
  r = await run({ [yml]: feed, [`${yml}.sig`]: otherSig });
  check("a feed signed with another key is refused", r !== "downloading" && /signature|refused/.test(r), r);
  r = await run({ [yml]: feed });
  check("a feed without a signature is refused", r !== "downloading" && /404|signature|refused/.test(r), r);
} finally { srv.close(); }
const failed = results.filter((x) => !x).length;
console.log(`${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
