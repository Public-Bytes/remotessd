#!/usr/bin/env node
// Checks the hashes that the four benchmark reports in this folder record about themselves, as far as the
// published data allows, and checks that redactions.json matches the published files.
// Usage: node docs/benchmarks/2026-12/verify.mjs   (Node 22 or later, no dependencies)
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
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

// Grok Bot: embedded script sources and the raw CSV, which bench.py wrote one row per measurement.
{
  const g = load("grok-bot.json");
  for (const [name, rec] of Object.entries(g.artifacts.scripts)) {
    check(`grok-bot.json artifacts.scripts["${name}"].sha256 over the embedded source`, sha256(Buffer.from(rec.source, "utf8")), rec.sha256);
  }
  let csv = csvLine(["run", "service", "test", "bytes", "concurrency", "iter", "seconds", "ok", "error", "ts"]);
  for (const r of g.raw_rows) {
    csv += csvLine([r.run, r.service, r.test, r.bytes, r.concurrency, r.iter, r.seconds.toFixed(6), r.ok ? 1 : 0, (r.error ?? "").slice(0, 200), r.unix_ts.toFixed(3)]);
  }
  check("grok-bot.json artifacts.raw_csv.rows equals the number of raw_rows", g.raw_rows.length, g.artifacts.raw_csv.rows);
  check("grok-bot.json artifacts.raw_csv.sha256 over the CSV rebuilt from raw_rows", sha256(csv), g.artifacts.raw_csv.sha256);
  skip("grok-bot.json artifacts.chart_png.sha256", "the chart is not published, cannot check");
  skip("grok-bot.json artifacts.summary_json.sha256", "the summary file is not published, cannot check");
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
    const data = load(name);
    for (const change of rec.changes) check(`redactions.json replacement in ${name} at ${change.path}`, walk(data, change.path), change.replacement);
  }
}

console.log(failures ? `${failures} check(s) failed` : "all checks passed");
process.exit(failures ? 1 : 0);
