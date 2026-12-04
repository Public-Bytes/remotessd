// The sign-in code email: the code is in the subject, the text part and the HTML (as one text run), and the only link goes to remotessd.com.
import assert from "node:assert/strict";
import { codeEmail } from "../src/code-email.js";

const m = codeEmail("482913");
assert.equal(m.subject, "482913 is your remoteSSD sign-in code");
assert.match(m.text, /482913/);
assert.match(m.html, />482913<\/div>/);   // one text run, so a copy gives exactly the code
assert.equal(m.html.match(/15 minutes/g).length, 2);   // preheader (hidden) and the intro
assert.equal(m.text.match(/15 minutes/g).length, 1);
assert.doesNotMatch(m.text, /https?:\/\//);
assert.deepEqual([...m.html.matchAll(/https?:\/\/[^"]+/g)].map((x) => new URL(x[0]).hostname.replace(/^app\./, "")), ["remotessd.com", "remotessd.com"]);
console.log("PASS the code email carries the code in subject, text and HTML");
