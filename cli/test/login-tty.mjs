// login must stop at Enter on a terminal and still read to the end of piped input. Needs util-linux `script`.
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const cli = join(dirname(fileURLToPath(import.meta.url)), "..", "remotessd.mjs");
const seen = [];
const srv = createServer((req, res) => { seen.push(req.headers.authorization || ""); res.setHeader("content-type", "application/json"); res.end('{"type":"dir","path":"/"}'); });
await new Promise((r) => srv.listen(0, "127.0.0.1", r));
const url = `http://127.0.0.1:${srv.address().port}`;
let fails = 0;
const ok = (name, cond) => { console.log((cond ? "PASS " : "FAIL ") + name); if (!cond) fails++; };

// feed: shell text that writes the key; the pseudo-terminal case then holds stdin open for 8 s so only Enter can end the read.
const run = (feed, wrap) => new Promise((resolve) => {
  const home = mkdtempSync(join(tmpdir(), "rssd-login-"));
  const cmd = `${process.execPath} ${cli} login --url ${url}`;
  const full = wrap ? `(${feed}; sleep 8) | script -qec '${cmd}' /dev/null` : `${feed} | ${cmd}`;
  const t0 = Date.now();
  const p = spawn("bash", ["-c", full], { env: { ...process.env, HOME: home, REMOTESSD_CONFIG_DIR: join(home, "cfg") } });
  let out = ""; p.stdout.on("data", (d) => out += d); p.stderr.on("data", (d) => out += d);
  const kill = wrap ? setTimeout(() => p.kill(), 6000) : null;
  const done = () => { clearTimeout(kill); resolve({ ms: Date.now() - t0, home, out }); };
  // the terminal case is finished once the config file exists
  if (wrap) { const iv = setInterval(() => { if (existsSync(join(home, "cfg", "config.json"))) { clearInterval(iv); p.kill(); done(); } }, 100); p.on("close", () => { clearInterval(iv); done(); }); }
  else p.on("close", done);
});

const tty = await run("sleep 0.5; echo KEYTTY", true);
ok("terminal login ends at Enter (key saved before stdin closes)", tty.ms < 5000 && existsSync(join(tty.home, "cfg", "config.json")) && JSON.parse(readFileSync(join(tty.home, "cfg", "config.json"), "utf8")).key === "KEYTTY");
const piped = await run("echo KEYPIPE", false);
ok("piped login reads the key", existsSync(join(piped.home, "cfg", "config.json")) && JSON.parse(readFileSync(join(piped.home, "cfg", "config.json"), "utf8")).key === "KEYPIPE");
srv.close();
process.exit(fails ? 1 : 0);
