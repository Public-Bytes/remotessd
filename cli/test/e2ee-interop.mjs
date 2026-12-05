// Interop helper for mount/e2ee_test.go: reads one JSON request on stdin, answers with JSON on stdout.
// {seed, dk, drive, names, content, hashes, env?} -> the same values computed in JavaScript, an envelope
// sealed to the seed's public key, and the drive key opened from env (an envelope made by the Go side).
import * as e from "../e2ee.mjs";
import { split as cliSplit } from "../cdc.mjs";
import { split as webSplit } from "../../web/src/cdc.ts";
let s = ""; for await (const c of process.stdin) s += c;
const q = JSON.parse(s);
const key = e.keyFromSeed(e.b64.dec(q.seed)), dk = e.b64.dec(q.dk), c = e.driveCrypt(dk);
const out = {
  pk: e.b64.enc(key.pk), fp: key.fp,
  names: q.names.map((n) => c.encName(n)),
  paths: q.names.map((n) => c.encPath("/" + n + "/x")),
  content: q.content.map((x) => e.b64.enc(c.sealContent(e.b64.dec(x)))),
  hashes: q.hashes.map((h) => c.encHash(h)),
  env: e.sealEnvelope(dk, key.pk, q.drive),
};
if (q.big) { // chunk lengths with the drive's own gear table, in the CLI and in the web app
  const b = Buffer.from(q.big, "base64");
  out.cutsCli = (await cliSplit(async (o, n) => b.subarray(o, o + n), b.length, c.gear)).map((p) => p.len);
  out.cutsWeb = (await webSplit(new Blob([b]), c.gear)).map((p) => p.len);
}
if (q.env) out.opened = e.b64.enc(e.openEnvelope(key, q.env, q.drive));
process.stdout.write(JSON.stringify(out));
