// The email sender (src/email.js): Nightmail mode, and EMAIL_FALLBACK when the first sender fails. Offline.
import assert from "node:assert/strict";
import { register } from "node:module";
register("data:text/javascript," + encodeURIComponent(`
export async function resolve(s, c, next) {
  if (s === "cloudflare:workers") return { url: "data:text/javascript,export class DurableObject {} export class WorkerEntrypoint {}", shortCircuit: true };
  return next(s, c);
}`));
const { sendEmail } = await import("../src/email.js");

const msg = { to: "a@example.com", subject: "S", text: "T", html: "<p>T</p>" };
const calls = [];
let answer = { status: 202, body: { id: "em_1" } };
globalThis.fetch = async (url, init) => {
  calls.push({ url: String(url), init });
  if (answer === "down") throw new TypeError("fetch failed");
  return new Response(JSON.stringify(answer.body), { status: answer.status, headers: { "content-type": "application/json" } });
};
const env = { EMAIL_MODE: "nightmail", NIGHTMAIL_API_KEY: "nm_key", EMAIL_FROM: "remoteSSD <signin@example.com>" };

// Nightmail: bearer key, From, body; the message id comes back.
let r = await sendEmail(env, msg);
assert.equal(r.mode, "nightmail"); assert.equal(r.id, "em_1");
assert.equal(calls[0].url, "https://nightmail.dev/v1/emails/send");
assert.equal(calls[0].init.headers.authorization, "Bearer nm_key");
assert.deepEqual(JSON.parse(calls[0].init.body), { from: "remoteSSD <signin@example.com>", to: "a@example.com", subject: "S", text: "T", html: "<p>T</p>" });
console.log("PASS Nightmail sends with the key and EMAIL_FROM");

// A refusal keeps Nightmail's error code, so sendFailure can map sending limits.
answer = { status: 429, body: { error: { code: "DAILY_LIMIT_EXCEEDED", message: "daily limit" } } };
await assert.rejects(sendEmail(env, msg), (e) => e.code === "DAILY_LIMIT_EXCEEDED");
console.log("PASS a Nightmail refusal carries its error code");

// Fallback: a refusal or an outage sends the same message through the fallback sender.
const sent = [];
const fb = { ...env, EMAIL_FALLBACK: "cloudflare", EMAIL: { send: async (m) => { sent.push(m); return { messageId: "cf_1" }; } } };
r = await sendEmail(fb, msg);
assert.equal(r.mode, "cloudflare"); assert.equal(sent.length, 1); assert.equal(sent[0].subject, "S");
answer = "down";
r = await sendEmail(fb, msg);
assert.equal(r.mode, "cloudflare"); assert.equal(sent.length, 2);
answer = { status: 202, body: { id: "em_2" } };
r = await sendEmail(fb, msg);
assert.equal(r.mode, "nightmail"); assert.equal(sent.length, 2);
console.log("PASS a refused or unreachable Nightmail falls back, and a working one doesn't");

// Both fail: the fallback's error reaches the caller.
answer = "down";
const quota = Object.assign(new Error("quota"), { code: "E_DAILY_LIMIT_EXCEEDED" });
await assert.rejects(sendEmail({ ...fb, EMAIL: { send: async () => { throw quota; } } }, msg), (e) => e.code === "E_DAILY_LIMIT_EXCEEDED");
console.log("PASS when both senders fail, the fallback's error is reported");
