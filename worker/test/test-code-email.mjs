// The sign-in code email: the code is in the subject, the text part and the HTML (as one text run), and the only link goes to remotessd.com.
import assert from "node:assert/strict";
import { codeEmail, mailName } from "../src/code-email.js";

const m = codeEmail("482913");
assert.equal(m.subject, "482913 is your remoteSSD sign-in code");
assert.match(m.text, /482913/);
assert.match(m.html, />482913<\/div>/);   // one text run, so a copy gives exactly the code
assert.equal(m.html.match(/15 minutes/g).length, 2);   // preheader (hidden) and the intro
assert.equal(m.text.match(/15 minutes/g).length, 1);
assert.doesNotMatch(m.text, /https?:\/\//);
assert.deepEqual([...m.html.matchAll(/https?:\/\/[^"]+/g)].map((x) => new URL(x[0]).hostname.replace(/^app\./, "")), ["remotessd.com", "remotessd.com"]);
console.log("PASS the code email carries the code in subject, text and HTML");

// The agent name in the sign-up email carries no markup, links or odd punctuation, and is short.
assert.equal(mailName("Claude Code on laptop"), "Claude Code on laptop");
assert.equal(mailName("Bob <b>from</b> bank: call 555 \"now\"; http://x.co"), "Bob bfromb bank call 555 now httpx.co");
assert.equal(mailName("<<>>"), "An agent");
assert.ok(mailName("a".repeat(100)).length === 40);
console.log("PASS the agent name in the sign-up email is plain");
