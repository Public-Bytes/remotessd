// Three-way merge of text files (line-based diff3), used when two saves started from the same version.
// merge3(base, ours, theirs) returns the merged bytes, or null when the files aren't text or the edits
// overlap (the caller then keeps the last save).
//
// Lines are compared without their line endings, so a file saved with CRLF by one editor and LF by
// another still merges. The result uses one line ending throughout: the one a side changed to, else the
// base file's dominant one.

export const MERGE_MAX = 8 * 1024 * 1024;
const MAX_EDITS = 2000; // a bigger edit distance than this is not worth merging

const utf8 = new TextDecoder("utf-8", { fatal: true });
export function textOf(bytes) {
  if (!bytes || bytes.length > MERGE_MAX || bytes.includes(0)) return null;
  try { return utf8.decode(bytes); } catch { return null; }
}

function split(s) {
  const crlf = (s.match(/\r\n/g) || []).length, lf = (s.match(/\n/g) || []).length - crlf;
  const lines = s.split(/\r?\n/);
  const eol = lines[lines.length - 1] === "";
  if (eol) lines.pop();
  return { lines, nl: crlf > lf ? "\r\n" : "\n", eol };
}
const pick = (b, o, t) => (o !== b ? o : t !== b ? t : b);

// Myers diff of a and b (arrays of ints). Returns hunks [a0, a1, b0, b1] (a[a0..a1) became b[b0..b1)),
// or null when more than MAX_EDITS lines differ. Common prefix and suffix are trimmed first, so an editor
// that rewrites a whole file but changes one line costs almost nothing.
function diff(a, b) {
  let s = 0, ea = a.length, eb = b.length;
  while (s < ea && s < eb && a[s] === b[s]) s++;
  while (ea > s && eb > s && a[ea - 1] === b[eb - 1]) { ea--; eb--; }
  const n = ea - s, m = eb - s;
  if (!n && !m) return [];
  if (!n || !m) return [[s, ea, s, eb]];
  const max = Math.min(n + m, MAX_EDITS), off = max + 1;
  const v = new Int32Array(2 * max + 3), trace = [];
  let found = -1;
  for (let d = 0; d <= max && found < 0; d++) {
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[off + k - 1] < v[off + k + 1]) ? v[off + k + 1] : v[off + k - 1] + 1;
      let y = x - k;
      while (x < n && y < m && a[s + x] === b[s + y]) { x++; y++; }
      v[off + k] = x;
      if (x >= n && y >= m) { found = d; break; }
    }
    trace.push(v.slice(off - d, off + d + 1)); // v[k] for k in [-d, d] after step d, at index k + d
  }
  if (found < 0) return null;
  const steps = []; // one inserted or deleted line each, from the end
  let x = n, y = m;
  for (let d = found; d > 0; d--) {
    const pv = trace[d - 1], at = (k) => pv[k + d - 1];
    const k = x - y;
    const down = k === -d || (k !== d && at(k - 1) < at(k + 1));
    const pk = down ? k + 1 : k - 1, px = at(pk), py = px - pk;
    steps.push(down ? [px, px, py, py + 1] : [px, px + 1, py, py]);
    x = px; y = py;
  }
  const hunks = [];
  for (let i = steps.length - 1; i >= 0; i--) {
    const [a0, a1, b0, b1] = steps[i], last = hunks[hunks.length - 1];
    if (last && last[1] === s + a0 && last[3] === s + b0) { last[1] = s + a1; last[3] = s + b1; }
    else hunks.push([s + a0, s + a1, s + b0, s + b1]);
  }
  return hunks;
}

// The content of base[g0..g1) after applying one side's hunks in that range.
function side(base, lines, hunks, g0, g1) {
  const out = [];
  let p = g0;
  for (const h of hunks) { for (; p < h[0]; p++) out.push(base[p]); for (let i = h[2]; i < h[3]; i++) out.push(lines[i]); p = h[1]; }
  for (; p < g1; p++) out.push(base[p]);
  return out;
}
const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);

export function merge3(baseB, oursB, theirsB) {
  const bs = textOf(baseB), os = textOf(oursB), ts = textOf(theirsB);
  if (bs == null || os == null || ts == null) return null;
  const B = split(bs), O = split(os), T = split(ts);
  const ids = new Map(), id = (l) => { let i = ids.get(l); if (i === undefined) ids.set(l, (i = ids.size)); return i; };
  const bi = B.lines.map(id), oi = O.lines.map(id), ti = T.lines.map(id);
  const ho = diff(bi, oi), ht = diff(bi, ti);
  if (!ho || !ht) return null;
  // Group hunks of both sides that touch the same base lines. Two inserts at the same point, or an insert
  // at the edge of a change, count as touching; changes to neighbouring lines do not.
  const all = [...ho.map((h) => [...h, 0]), ...ht.map((h) => [...h, 1])].sort((x, y) => x[0] - y[0] || x[1] - y[1]);
  const groups = [];
  for (const h of all) {
    let g = groups[groups.length - 1];
    if (!(g && (h[0] < g.a1 || (h[0] === g.a1 && (h[0] === h[1] || g.endsEmpty))))) groups.push((g = { a0: h[0], a1: h[1], h: [[], []], endsEmpty: false }));
    if (h[1] >= g.a1) { g.endsEmpty = h[0] === h[1] || (h[1] === g.a1 && g.endsEmpty); g.a1 = h[1]; }
    g.h[h[4]].push(h);
  }
  const out = [];
  let p = 0;
  for (const g of groups) {
    for (; p < g.a0; p++) out.push(B.lines[p]);
    const [go, gt] = g.h;
    const so = side(B.lines, O.lines, go, g.a0, g.a1), st = side(B.lines, T.lines, gt, g.a0, g.a1);
    if (go.length && gt.length && !same(so, st)) return null; // both sides changed the same lines differently
    out.push(...(go.length ? so : st));
    p = g.a1;
  }
  for (; p < B.lines.length; p++) out.push(B.lines[p]);
  const nl = pick(B.nl, O.nl, T.nl), eol = pick(B.eol, O.eol, T.eol);
  let s = out.join(nl);
  if (eol && out.length) s += nl;
  return new TextEncoder().encode(s);
}
