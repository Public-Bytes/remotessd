#!/usr/bin/env node
// Writes the Wrangler config for one environment from the production templates (worker/wrangler.jsonc and
// mcp/wrangler.jsonc), so staging and production differ only in the fields set here.
//   node scripts/wrangler-config.mjs <app|mcp> <template> <out> <settings.json>
// settings.json holds: env, appName, mcpName, bucket, releasesBucket, db, dbId, kvId, appUrl, mcpUrl, customDomains,
// and for the app optionally driveCap, maxAccounts, newEmailHourly, newEmailPerIpHourly, alertEmail,
// rateLimitIds [auth, email, auth per network], copyBucket (a second R2 bucket for a copy of file contents,
// docs/operations.md), and for both turnstileSiteKey (else the template's, which only
// works on the production hostnames).
// The app keeps the template's entry (src/ops.js), cron trigger and alert thresholds.
import { readFileSync, writeFileSync } from "node:fs";

// JSONC: drop // and /* */ comments outside strings, then trailing commas.
export function parseJsonc(src) {
  let out = "", i = 0, str = false;
  while (i < src.length) {
    const c = src[i], n = src[i + 1];
    if (str) {
      out += c;
      if (c === "\\") { out += n; i += 2; continue; }
      if (c === '"') str = false;
      i++;
    } else if (c === '"') { str = true; out += c; i++; }
    else if (c === "/" && n === "/") { while (i < src.length && src[i] !== "\n") i++; }
    else if (c === "/" && n === "*") { i = src.indexOf("*/", i + 2) + 2; }
    else { out += c; i++; }
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, "$1"));
}

const [kind, template, outFile, settingsFile] = process.argv.slice(2);
const s = JSON.parse(readFileSync(settingsFile, "utf8"));
const c = parseJsonc(readFileSync(template, "utf8"));
const host = (url) => new URL(url).host;

// Custom domains (production) or workers.dev (staging and other test environments).
const domains = (url) => {
  if (s.customDomains) { c.workers_dev = false; c.routes = [{ pattern: host(url), custom_domain: true }]; }
  else { c.workers_dev = true; delete c.routes; }
};

if (kind === "app") {
  c.name = s.appName;
  domains(s.appUrl);
  Object.assign(c.vars, {
    PUBLIC_URL: s.appUrl,
    LINK_BASE: `${s.appUrl}/signin`,
    MCP_URL: `${s.mcpUrl}/mcp`,
    SIGNIN_ORIGINS: s.mcpUrl,
    BILLING_RETURN_URL: `${s.appUrl}/billing`,
  });
  // Request caps: a lifetime request cap per drive and a cap on accounts, for environments that are not
  // production. /__stats reports the total against them.
  if (s.driveCap) c.vars.DRIVE_CAP = String(s.driveCap);
  if (s.maxAccounts != null) c.vars.MAX_ACCOUNTS = String(s.maxAccounts);
  if (s.newEmailHourly != null) c.vars.NEW_EMAIL_HOURLY = String(s.newEmailHourly);
  if (s.newEmailPerIpHourly != null) c.vars.NEW_EMAIL_PER_IP_HOURLY = String(s.newEmailPerIpHourly);
  if (s.turnstileSiteKey) c.vars.TURNSTILE_SITEKEY = s.turnstileSiteKey;
  if (s.alertEmail) c.vars.ALERT_EMAIL = s.alertEmail;
  if (s.rateLimitIds) c.ratelimits.forEach((r, i) => { r.namespace_id = String(s.rateLimitIds[i]); });
  for (const b of c.r2_buckets) b.bucket_name = b.binding === "RELEASES" && s.releasesBucket ? s.releasesBucket : s.bucket;
  if (s.copyBucket) c.r2_buckets.push({ binding: "CHUNKS_COPY", bucket_name: s.copyBucket });
  // ENV=production makes the Worker ignore TEST_KEY, which test environments need.
  if (s.env !== "production") { delete c.vars.ENV; c.vars.MANAGED_PAYMENTS = "off"; }
  Object.assign(c.d1_databases[0], { database_name: s.db, database_id: s.dbId });
} else if (kind === "mcp") {
  c.name = s.mcpName;
  domains(s.mcpUrl);
  c.vars.PUBLIC_URL = s.mcpUrl;
  c.kv_namespaces[0].id = s.kvId;
  c.services[0].service = s.appName;
  if (s.turnstileSiteKey) c.vars.TURNSTILE_SITEKEY = s.turnstileSiteKey;
} else {
  console.error("kind must be app or mcp");
  process.exit(2);
}
writeFileSync(outFile, JSON.stringify(c, null, 2) + "\n");
