// Unit test of the three-way merge (src/merge.js). Usage: node worker/test/test-merge.mjs
import { merge3 } from "../src/merge.js";
const E = (s) => new TextEncoder().encode(s), D = (b) => b == null ? null : new TextDecoder().decode(b);
let f = 0; const t = (name, got, want) => { const ok = got === want; if (!ok) f++; console.log(ok ? "ok  " : "FAIL", name, ok ? "" : JSON.stringify({ got, want })); };
const base = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join("\n") + "\n";
const top = base.replace("line 2\n", "line 2 TOP\n"), bot = base.replace("line 19\n", "line 19 BOTTOM\n");
t("top+bottom", D(merge3(E(base), E(bot), E(top))), base.replace("line 2\n", "line 2 TOP\n").replace("line 19\n", "line 19 BOTTOM\n"));
t("same line differs -> null", D(merge3(E(base), E(base.replace("line 5", "A")), E(base.replace("line 5", "B")))), null);
t("same change both", D(merge3(E(base), E(top), E(top))), top);
t("adjacent lines merge", D(merge3(E(base), E(base.replace("line 5\n", "X\n")), E(base.replace("line 6\n", "Y\n")))), base.replace("line 5\n", "X\n").replace("line 6\n", "Y\n"));
const crl = base.replace(/\n/g, "\r\n");
t("crlf", D(merge3(E(crl), E(bot.replace(/\n/g, "\r\n")), E(top.replace(/\n/g, "\r\n")))), base.replace("line 2\n", "line 2 TOP\n").replace("line 19\n", "line 19 BOTTOM\n").replace(/\n/g, "\r\n"));
t("crlf theirs, lf ours editor", D(merge3(E(crl), E(bot), E(top.replace(/\n/g, "\r\n")))), base.replace("line 2\n", "line 2 TOP\n").replace("line 19\n", "line 19 BOTTOM\n"));
t("binary -> null", D(merge3(E(base), new Uint8Array([1, 0, 2]), E(top))), null);
t("insert top & append", D(merge3(E(base), E("new first\n" + base), E(base + "appended\n"))), "new first\n" + base + "appended\n");
t("both append differently -> null", D(merge3(E(base), E(base + "a\n"), E(base + "b\n"))), null);
t("delete vs edit elsewhere", D(merge3(E(base), E(base.replace("line 3\n", "")), E(bot))), base.replace("line 3\n", "").replace("line 19\n", "line 19 BOTTOM\n"));
t("no final newline kept", D(merge3(E("a\nb\nc"), E("A\nb\nc"), E("a\nb\nC"))), "A\nb\nC");
// 3-way: base -> A (top), then merge with B (bottom), then C (middle) on base
const m1 = D(merge3(E(base), E(bot), E(top)));
const m2 = D(merge3(E(base), E(base.replace("line 10\n", "MID\n")), E(m1)));
t("three saves", m2, top.replace("line 19\n", "line 19 BOTTOM\n").replace("line 10\n", "MID\n"));
// random stress: non-overlapping edits on big files
const big = Array.from({ length: 5000 }, (_, i) => `row ${i} ${i * 7919 % 1000}`);
const a = [...big]; a[100] = "changed A"; a.splice(2000, 0, "ins A");
const b = [...big]; b[4000] = "changed B"; b.splice(300, 3);
const want = [...big]; want[4000] = "changed B"; want[100] = "changed A"; want.splice(2000, 0, "ins A"); want.splice(300, 3);
t("big", D(merge3(E(big.join("\n")), E(a.join("\n")), E(b.join("\n")))), want.join("\n"));
process.exit(f ? 1 : 0);
