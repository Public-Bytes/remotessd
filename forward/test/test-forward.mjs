// Unit tests for the forwarder and unforward(): the target Worker sees the public URL and the visitor's IP
// only when the shared secret matches. Usage: node forward/test/test-forward.mjs
import fwd, { target } from "../src/index.js";
import { unforward } from "../../worker/src/forwarded.js";

let fails = 0;
const ok = (c, m) => { console.log(`${c ? "ok  " : "FAIL"} ${m}`); if (!c) fails++; };
const env = { FORWARD_SECRET: "s3cret", TARGETS: JSON.stringify({ "app.example.com": "https://app.x.workers.dev" }) };

ok(target(env, new URL("https://app.example.com/a/b?c=1")).href === "https://app.x.workers.dev/a/b?c=1", "maps hostname, path and query");
ok(target(env, new URL("https://other.example.com/")) === null, "unknown hostname has no target");

let sent = null;
globalThis.fetch = async (r) => { sent = r; return new Response("hi"); };
await fwd.fetch(new Request("https://app.example.com/signin?x=1", { headers: { "cf-connecting-ip": "203.0.113.9" } }), env);
ok(sent.url === "https://app.x.workers.dev/signin?x=1", "forwards to the target origin");
const back = await unforward(sent, env);
ok(back.url === "https://app.example.com/signin?x=1", "target sees the public URL");
ok(back.headers.get("cf-connecting-ip") === "203.0.113.9", "target sees the visitor's IP");
ok(!back.headers.has("x-rssd-forward") && !back.headers.has("x-rssd-url") && !back.headers.has("x-rssd-ip"), "forwarding headers are removed");

const forged = new Request("https://app.x.workers.dev/signin", { headers: { "x-rssd-forward": "wrong", "x-rssd-url": "https://evil.example/", "x-rssd-ip": "1.2.3.4", "cf-connecting-ip": "198.51.100.1" } });
const f = await unforward(forged, env);
ok(f.url === "https://app.x.workers.dev/signin" && f.headers.get("cf-connecting-ip") === "198.51.100.1", "a wrong secret changes nothing but the removed headers");
ok(!f.headers.has("x-rssd-url"), "a wrong secret still removes the headers");
const unset = await unforward(sent, {});
ok(unset.url === "https://app.x.workers.dev/signin?x=1", "without FORWARD_SECRET nothing is believed");
const plain = new Request("https://app.x.workers.dev/");
ok((await unforward(plain, env)) === plain, "a request without the header is passed through untouched");

const r403 = await fwd.fetch(new Request("https://app.example.com/__email", { method: "POST", body: "{}" }), env);
ok(r403.status === 403, "email relay refuses without the secret");
let mail = null;
const envMail = { ...env, EMAIL: { send: async (m) => { mail = m; return { messageId: "m1" }; } } };
const r = await fwd.fetch(new Request("https://app.example.com/__email", { method: "POST", headers: { "x-rssd-forward": "s3cret" }, body: JSON.stringify({ from: "Name <a@example.com>", to: "b@example.com", subject: "s", text: "t" }) }), envMail);
ok(r.status === 200 && (await r.json()).id === "m1" && mail.from.email === "a@example.com" && mail.from.name === "Name", "email relay sends with the secret");

console.log(fails ? `${fails} FAILED` : "all passed");
process.exit(fails ? 1 : 0);
