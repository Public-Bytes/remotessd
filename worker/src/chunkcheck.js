// Scheduled jobs on the contents in R2 (docs/operations.md, "Second copy of file contents"), run from the cron in ops.js.
// - Weekly check (CHUNK_CHECK_SAMPLE chunks per drive, 0 = off): the drive picks that many of its chunk rows at random and
//   asks R2 for each object's head; a missing or wrong-sized object is logged as chunks_missing and emailed to ALERT_EMAIL.
// - Second copy (only with the CHUNKS_COPY bucket binding): each run copies the chunks stored since its last run, for the
//   drives with activity since then, into CHUNKS_COPY under the same key.
import { log } from "./obs.js";
import { sendEmail } from "./email.js";

const WEEK = 7 * 86400_000, DRIVES = 50, COPY_MAX = 100;
const op = (env, drive, name, a) => env.DRIVE.get(env.DRIVE.idFromName(drive)).op(name, a, { internal: true });

export async function chunkJobs(env, now = Date.now()) {
  const db = env.DB;
  const last = async (name) => ((await db.prepare("SELECT sent FROM ops_alerts WHERE name=?").bind(name).first()) || {}).sent || 0;
  const mark = (name) => db.prepare("INSERT INTO ops_alerts(name,sent,value) VALUES(?,?,0) ON CONFLICT(name) DO UPDATE SET sent=excluded.sent").bind(name, now).run();
  const out = { copied: 0, checked: 0, bad: [] };
  if (env.CHUNKS_COPY) {
    const since = await last("_copy");
    const drives = (await db.prepare("SELECT drive FROM drive_usage WHERE updated>? ORDER BY updated LIMIT ?").bind(since, DRIVES).all()).results;
    for (const { drive } of drives) {
      const r = await op(env, drive, "admin_chunk_copy", { max: COPY_MAX });
      out.copied += r.copied || 0;
      // More to copy: the drive counts as active again at the next run.
      if (r.more) await db.prepare("UPDATE drive_usage SET updated=? WHERE drive=?").bind(now, drive).run();
    }
    await mark("_copy");
  }
  const sample = Number(env.CHUNK_CHECK_SAMPLE) || 0;
  if (sample && now - await last("_chunkcheck") >= WEEK) {
    const drives = (await db.prepare("SELECT drive FROM drive_usage WHERE bytes>0 ORDER BY RANDOM() LIMIT ?").bind(DRIVES).all()).results;
    for (const { drive } of drives) {
      const r = await op(env, drive, "admin_chunk_check", { sample });
      out.checked += r.sampled || 0;
      if (r.missing && r.missing.length) out.bad.push({ drive, missing: r.missing.length, of: r.sampled, first: r.missing[0] });
    }
    await mark("_chunkcheck");
    if (out.bad.length) {
      log("error", "chunks_missing", { drives: out.bad.length, bad: out.bad.slice(0, 10) });
      if (env.ALERT_EMAIL) {
        const text = `remoteSSD found chunk rows with no object in R2 (a sample of ${sample} per drive):\n\n` +
          out.bad.map((b) => `- drive ${b.drive}: ${b.missing} of ${b.of} sampled, e.g. ${b.first}`).join("\n") +
          "\n\nRestore the objects from the second copy if there is one. Runbook: docs/operations.md.\n";
        await sendEmail(env, { to: env.ALERT_EMAIL, subject: "remoteSSD alert: file contents missing from R2", text });
      }
    }
  }
  return out;
}
