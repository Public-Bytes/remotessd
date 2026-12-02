// remoteSSD uptime monitor (docs/operations.md, "Uptime monitor"). A cron-only Worker of its own: every
// few minutes it checks each target in TARGETS and emails ALERT_EMAIL when one goes down and when it
// comes back. The status page (status/) only probes when someone opens it, so it can't alert by itself.
//   TARGETS     JSON [{ "name": "App", "url": "https://app.example.com/__health", "status": 200, "body": "\"ok\":true" }]
//               "status" is the HTTP status expected (default 200); "body", if set, must appear in the answer.
//   FAIL_RUNS   failed runs in a row before a target counts as down (default 2), so one lost probe doesn't page
//   ALERT_EMAIL secret: where alerts go. Without it, changes are only logged.
//   EMAIL_FROM  sender on a domain with Cloudflare Email Sending enabled
// State (which targets are down, failures in a row) lives in one Durable Object, because a cron run may
// start in any Cloudflare location and must see the previous run's result.
import { DurableObject } from "cloudflare:workers";
import { parse, probe, step, message } from "./check.js";

export class UptimeState extends DurableObject {
  async run(results, failRuns, now) {
    const prev = (await this.ctx.storage.get("state")) || {};
    const { next, changes } = step(prev, results, failRuns, now);
    if (JSON.stringify(next) !== JSON.stringify(prev)) await this.ctx.storage.put("state", next);
    return changes;
  }
}

async function check(env, now) {
  const targets = parse(env.TARGETS, []).filter((t) => t && t.name && t.url);
  let results = await Promise.all(targets.map(async (t) => ({ name: t.name, url: t.url, ...(await probe(t)) })));
  // One quick retry for failures, so a single dropped connection doesn't count.
  if (results.some((r) => !r.ok)) {
    await new Promise((r) => setTimeout(r, 3000));
    results = await Promise.all(results.map(async (r, i) => r.ok ? r : { name: r.name, url: r.url, ...(await probe(targets[i])) }));
  }
  const stub = env.STATE.get(env.STATE.idFromName("state"));
  const changes = await stub.run(results, Number(env.FAIL_RUNS) || 2, now);
  if (results.some((r) => !r.ok) || changes.length) console.log(JSON.stringify({ level: changes.length ? "warn" : "info", event: "uptime", results, changes: changes.map((c) => `${c.name}:${c.change}`) }));
  if (!changes.length) return;
  if (!env.ALERT_EMAIL || !env.EMAIL || !env.EMAIL_FROM) return console.log(JSON.stringify({ level: "warn", event: "uptime_no_email" }));
  const m = /^\s*(.*?)\s*<([^>]+)>\s*$/.exec(env.EMAIL_FROM);
  const { subject, text } = message(changes, results, now);
  try {
    await env.EMAIL.send({ from: m ? { name: m[1], email: m[2] } : env.EMAIL_FROM, to: env.ALERT_EMAIL, subject, text });
    console.log(JSON.stringify({ level: "info", event: "uptime_email_sent", subject }));
  } catch (e) {
    console.log(JSON.stringify({ level: "error", event: "uptime_email_failed", error: String(e && e.message || e).slice(0, 200) }));
  }
}

export default {
  async scheduled(event, env, ctx) {
    await check(env, event.scheduledTime || Date.now());
  },
};
