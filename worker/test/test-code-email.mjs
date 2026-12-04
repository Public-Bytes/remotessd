// The sign-in code email: the code is in the subject, the text part and the HTML (one cell per digit), and the only link goes to remotessd.com.
import assert from "node:assert/strict";
import { codeEmail } from "../src/code-email.js";

const m = codeEmail("482913");
assert.equal(m.subject, "482913 is your remoteSSD sign-in code");
assert.match(m.text, /482913/);
assert.match(m.html, />4<\/td>.*>8<\/td>.*>2<\/td>.*>9<\/td>.*>1<\/td>.*>3<\/td>/s);
assert.doesNotMatch(m.text, /https?:\/\//);
assert.deepEqual([...m.html.matchAll(/https?:\/\/[^"]+/g)].map((x) => new URL(x[0]).hostname.replace(/^app\./, "")), ["remotessd.com", "remotessd.com"]);
console.log("PASS the code email carries the code in subject, text and HTML");
