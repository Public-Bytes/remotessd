#!/usr/bin/env node
// Checks the hashes that the four benchmark reports in this folder record about themselves, as far as the
// published data allows, and checks that redactions.json matches the published files.
// Usage: node docs/benchmarks/2026-12/verify.mjs   (Node 22 or later, no dependencies)
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const sha256 = (data) => createHash("sha256").update(data).digest("hex");
const raw = (name) => readFileSync(join(here, name));
const load = (name) => JSON.parse(raw(name).toString("utf8"));

let failures = 0;
function check(label, actual, expected) {
  const ok = actual === expected;
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${label}${ok ? "" : ` (expected ${expected}, got ${actual})`}`);
}
const skip = (label, why) => console.log(`SKIP ${label}: ${why}`);

// Python's json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=True, allow_nan=False).
// Parsing keeps each number's source text, because Python writes 5 (int) and 5.0 (float) differently.
class PyNumber {
  constructor(source) { this.source = source; }
}
function parseKeepingNumbers(text) {
  return JSON.parse(text, (key, value, context) => {
    if (typeof value !== "number") return value;
    if (!context || typeof context.source !== "string") throw new Error("this Node version lacks JSON.parse source text; use Node 22 or later");
    return new PyNumber(context.source);
  });
}
function pyFloat(x) {
  if (!Number.isFinite(x)) throw new Error("NaN or Infinity is not allowed");
  const sign = x < 0 || Object.is(x, -0) ? "-" : "";
  if (x === 0) return `${sign}0.0`;
  const [mantissa, exp] = Math.abs(x).toExponential().split("e");
  const digits = mantissa.replace(".", "");
  const e = Number(exp);
  if (e >= -4 && e < 16) {
    if (e < 0) return `${sign}0.${"0".repeat(-e - 1)}${digits}`;
    const whole = digits.padEnd(e + 1, "0");
    const intPart = whole.slice(0, e + 1);
    const frac = whole.slice(e + 1) || "0";
    return `${sign}${intPart}.${frac}`;
  }
  const m = digits.length > 1 ? `${digits[0]}.${digits.slice(1)}` : digits;
  return `${sign}${m}e${e < 0 ? "-" : "+"}${String(Math.abs(e)).padStart(2, "0")}`;
}
function pyString(s) {
  let out = '"';
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    const ch = s[i];
    if (ch === '"') out += '\\"';
    else if (ch === "\\") out += "\\\\";
    else if (ch === "\n") out += "\\n";
    else if (ch === "\r") out += "\\r";
    else if (ch === "\t") out += "\\t";
    else if (ch === "\b") out += "\\b";
    else if (ch === "\f") out += "\\f";
    else if (c >= 0x20 && c <= 0x7e) out += ch;
    else out += "\\u" + c.toString(16).padStart(4, "0");
  }
  return out + '"';
}
const byCodePoint = (a, b) => {
  const x = [...a], y = [...b];
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    const d = x[i].codePointAt(0) - y[i].codePointAt(0);
    if (d) return d;
  }
  return x.length - y.length;
};
function pyDumps(v) {
  if (v === null) return "null";
  if (v === true) return "true";
  if (v === false) return "false";
  if (v instanceof PyNumber) {
    return /[.eE]/.test(v.source) ? pyFloat(Number(v.source)) : BigInt(v.source).toString();
  }
  if (typeof v === "string") return pyString(v);
  if (Array.isArray(v)) return `[${v.map(pyDumps).join(",")}]`;
  const keys = Object.keys(v).sort(byCodePoint);
  return `{${keys.map((k) => `${pyString(k)}:${pyDumps(v[k])}`).join(",")}}`;
}

// Python csv.writer with its defaults: comma, minimal quoting, "\r\n" line endings.
function csvLine(fields) {
  return fields.map((f) => {
    const s = String(f);
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  }).join(",") + "\r\n";
}

function parseCsv(text) {
  const rows = [];
  let row = [], field = "", quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (ch === '"') quoted = false;
      else field += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") { row.push(field); field = ""; }
    else if (ch === "\r" && text[i + 1] === "\n") { row.push(field); rows.push(row); row = []; field = ""; i++; }
    else field += ch;
  }
  if (field || row.length) { row.push(field); rows.push(row); }
  const [header, ...body] = rows;
  return body.map((r) => Object.fromEntries(header.map((h, i) => [h, r[i]])));
}

// The statistics analyze.py computes for each (service, test, bytes, concurrency) group of successful rows.
function grokStats(rows) {
  const groups = new Map();
  for (const r of rows) {
    if (r.ok !== "1" || r.test === "warmup") continue;
    const key = JSON.stringify([r.service, r.test, Number(r.bytes), Number(r.concurrency)]);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(Number(r.seconds));
  }
  const pct = (sorted, p) => {
    const i = (sorted.length - 1) * p, lo = Math.floor(i), hi = Math.min(lo + 1, sorted.length - 1);
    return sorted[lo] + (sorted[hi] - sorted[lo]) * (i - lo);
  };
  const out = new Map();
  for (const [key, v] of groups) {
    const [, test, bytes, concurrency] = JSON.parse(key);
    const s = [...v].sort((a, b) => a - b);
    const mean = v.reduce((a, b) => a + b, 0) / v.length;
    const d = {
      n: v.length, mean, p50: pct(s, 0.5), p95: pct(s, 0.95), p99: pct(s, 0.99), min: s[0], max: s[s.length - 1],
      stdev: Math.sqrt(v.reduce((a, x) => a + (x - mean) ** 2, 0) / v.length),
    };
    if (test === "upload" || test === "download") d.MBps_median = bytes / 1e6 / d.p50;
    if (test.endsWith("_wall")) { d.ops_per_s = concurrency && Math.trunc(bytes / 4096) / v[0]; d.MBps_median = null; }
    out.set(key, d);
  }
  return out;
}
function compareStats(label, computed, reported, tolerance) {
  let bad = [];
  const keys = new Set(reported.map((d) => JSON.stringify([d.service, d.test, d.bytes, d.concurrency])));
  if (keys.size !== computed.size || [...keys].some((k) => !computed.has(k))) bad.push("the set of groups differs");
  for (const d of reported) {
    const key = JSON.stringify([d.service, d.test, d.bytes, d.concurrency]);
    const c = computed.get(key);
    if (!c) continue;
    for (const [field, value] of Object.entries(c)) {
      const r = d[field];
      const ok = value === null || r === null || field === "n" ? value === r : Math.abs(value - r) <= tolerance(r);
      if (!ok) bad.push(`${key} ${field}: computed ${value}, reported ${r}`);
    }
  }
  check(`${label} (${computed.size} groups)`, bad.length ? bad.slice(0, 3).join("; ") : "match", "match");
}

// Grok Bot: the published run files, the embedded scripts and rows, and the statistics recomputed from the CSV.
{
  const g = load("grok-bot.json");
  const a = g.artifacts;
  for (const [name, rec] of Object.entries(a.scripts)) {
    check(`grok-bot.json artifacts.scripts["${name}"].sha256 over the embedded source`, sha256(Buffer.from(rec.source, "utf8")), rec.sha256);
    check(`grok-bot/${name} matches artifacts.scripts["${name}"].sha256`, sha256(raw(`grok-bot/${name}`)), rec.sha256);
  }
  check(`grok-bot/${a.raw_csv.path} matches artifacts.raw_csv.sha256`, sha256(raw(`grok-bot/${a.raw_csv.path}`)), a.raw_csv.sha256);
  check(`grok-bot/${a.chart_png.path} matches artifacts.chart_png.sha256`, sha256(raw(`grok-bot/${a.chart_png.path}`)), a.chart_png.sha256);
  check(`grok-bot/${a.summary_json.path} matches artifacts.summary_json.sha256`, sha256(raw(`grok-bot/${a.summary_json.path}`)), a.summary_json.sha256);

  let rebuilt = csvLine(["run", "service", "test", "bytes", "concurrency", "iter", "seconds", "ok", "error", "ts"]);
  for (const r of g.raw_rows) {
    rebuilt += csvLine([r.run, r.service, r.test, r.bytes, r.concurrency, r.iter, r.seconds.toFixed(6), r.ok ? 1 : 0, (r.error ?? "").slice(0, 200), r.unix_ts.toFixed(3)]);
  }
  const csvText = raw(`grok-bot/${a.raw_csv.path}`).toString("utf8");
  check("grok-bot.json artifacts.raw_csv.rows equals the number of raw_rows", g.raw_rows.length, a.raw_csv.rows);
  check(`grok-bot/${a.raw_csv.path} equals the ${g.raw_rows.length} rows embedded in raw_rows`, csvText === rebuilt, true);

  const stats = grokStats(parseCsv(csvText));
  compareStats("grok-bot.json summary_stats recomputed from the CSV, within 5e-7 (the report rounds to 6 decimals)",
    stats, g.summary_stats, () => 5e-7 + 1e-12);
  compareStats(`grok-bot/${a.summary_json.path} recomputed from the CSV, within a relative 1e-9`,
    stats, load(`grok-bot/${a.summary_json.path}`).summary, (r) => 1e-9 * Math.max(1, Math.abs(r)));

  const sums = raw("grok-bot/SHA256SUMS").toString("utf8").trim().split("\n").map((l) => l.match(/^([0-9a-f]{64}) {2}(.+)$/));
  for (const [, hash, name] of sums) check(`grok-bot/SHA256SUMS entry for ${name}`, sha256(raw(`grok-bot/${name}`)), hash);
  const listed = sums.map((m) => m[2]).sort().join(",");
  const present = readdirSync(join(here, "grok-bot")).filter((n) => n !== "SHA256SUMS").sort().join(",");
  check("grok-bot/SHA256SUMS lists every file in the folder", listed, present);
}

// Muse by Meta: the embedded support module and script, hashed as their UTF-8 text.
{
  const m = load("muse-meta.json").how_to_reproduce;
  check("muse-meta.json how_to_reproduce.reproduction_support_module_sha256", sha256(Buffer.from(m.reproduction_support_module, "utf8")), m.reproduction_support_module_sha256);
  check("muse-meta.json how_to_reproduce.reproduction_script_sha256", sha256(Buffer.from(m.reproduction_script, "utf8")), m.reproduction_script_sha256);
}

// OpenAI Codex: the recorded run in its stated canonical encoding, and the embedded files.
{
  const c = parseKeepingNumbers(raw("openai-codex.json").toString("utf8"));
  check("openai-codex.json integrity.recorded_run_canonical_sha256", sha256(Buffer.from(pyDumps(c.recorded_run), "utf8")), c.integrity.recorded_run_canonical_sha256);
  for (const [name, rec] of Object.entries(c.embedded_files)) {
    check(`openai-codex.json embedded_files["${name}"].sha256`, sha256(Buffer.from(rec.text, "utf8")), rec.sha256);
  }
  skip("openai-codex.json integrity.original_raw_export_sha256", "the raw export file is not published, cannot check");
}

// Cursor Cloud Agent: the report records no hashes of its own.
skip("cursor-cloud-agent.json", "the report records no hashes of its own");

// redactions.json: published hashes and the replacement values.
{
  const r = load("redactions.json");
  const walk = (obj, path) => {
    const parts = [...path.matchAll(/\[("(?:[^"\\]|\\.)*")\]|([^.[\]]+)/g)].map((m) => (m[1] ? JSON.parse(m[1]) : m[2]));
    return parts.reduce((o, k) => o[k], obj);
  };
  for (const [name, rec] of Object.entries(r.files)) {
    check(`redactions.json published_sha256 for ${name}`, sha256(raw(name)), rec.published_sha256);
    if (name.endsWith(".json")) {
      const data = load(name);
      for (const change of rec.changes) check(`redactions.json replacement in ${name} at ${change.path}`, walk(data, change.path), change.replacement);
    } else {
      const lines = raw(name).toString("utf8").split("\n");
      for (const change of rec.changes) check(`redactions.json replacement in ${name} at line ${change.line}`, lines[change.line - 1], change.replacement);
    }
  }
}

console.log(failures ? `${failures} check(s) failed` : "all checks passed");
process.exit(failures ? 1 : 0);
