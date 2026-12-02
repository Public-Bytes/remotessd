// Offline check of how a restore answers when Cloudflare has no restore history for the drive yet (its first
// minute or so), or the time asked is before the drive existed: answers the client can explain, not a 500.
// Usage: node worker/test/test-restore-new.mjs
import { register } from "node:module";

register("data:text/javascript," + encodeURIComponent(`
export async function resolve(s, c, next) {
  if (s === "cloudflare:workers") return { url: "data:text/javascript,export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } } export class WorkerEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }", shortCircuit: true };
  return next(s, c);
}`));
const { RemotessdDrive } = await import("../src/drive.js");

let fails = 0;
const ok = (c, m) => { console.log(`${c ? "PASS" : "FAIL"} ${m}`); if (!c) fails++; };

const drive = (fail) => Object.assign(Object.create(RemotessdDrive.prototype), {
  pitrFind: async () => ({ bookmark: "0000000a-00000000-00000000-00000000", how: "approximate", at: null, exact: false }),
  ctx: { abort() {}, storage: { onNextSessionRestoreBookmark: async () => { throw new Error(fail); } } },
});

const r = await drive("Error: This database has no history.").restore(Date.now() - 1000);
ok(r.status === 409 && r.errno === "ETOONEW", `a drive with no history yet answers 409 ETOONEW (${r.status} ${r.errno})`);
ok(/too new to restore yet; try again in a minute/.test(r.error), "the answer says to try again in a minute");

const e = await drive("Error: Requested time is before this database existed.").restore(Date.now() - 1000);
ok(e.status === 400 && e.errno === "EINVAL" && /did not exist yet/.test(e.error), "a time before the drive existed is a 400");

const b = await drive("Error: invalid bookmark").restore(null, "0000000a-00000000-00000000-00000000");
ok(b.status === 400 && b.errno === "EINVAL", "a bad bookmark is still a 400");

const o = await drive("Error: storage broke").restore(Date.now() - 1000);
ok(o.status === 500 && o.errno === "EIO", "any other failure is still a 500");

process.exit(fails ? 1 : 0);
